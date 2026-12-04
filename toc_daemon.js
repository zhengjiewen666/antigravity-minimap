const fs = require('fs');
const path = require('path');
const net = require('net');
const http = require('http');
const { execFile } = require('child_process');

// 静默守护模式下，安全处理断开的管道输出，防止无终端窗口时抛出 EPIPE 崩溃
if (process.stdout) process.stdout.on('error', () => {});
if (process.stderr) process.stderr.on('error', () => {});
const origLog = console.log;
console.log = (...args) => {
  try {
    if (process.stdout && process.stdout.writable) origLog(...args);
  } catch (e) {}
};

const logFile = path.join(process.env.USERPROFILE, '.gemini', 'antigravity', 'daemon.log');
function log(...args) {
  const line = `[${new Date().toLocaleTimeString()}] ` + args.map(a => typeof a === 'object' ? JSON.stringify(a) : a).join(' ') + '\n';
  try {
    fs.appendFileSync(logFile, line);
    if (fs.statSync(logFile).size > 1024 * 1024) {
      fs.truncateSync(logFile, 0);
    }
  } catch (e) {}
}

process.on('uncaughtException', (err) => { log('uncaughtException:', err.message); });
process.on('unhandledRejection', (reason) => { log('unhandledRejection:', String(reason)); });

let lastConvId = null;
let lastPromptsHash = '';
let connectedTargetUrl = null;
let ws = null;
let reconnectTimer = null;
let loopSyncTimer = null;
let loopSyncGen = 0;
let antigravityMonitorTimer = null;
let isShuttingDown = false;
let checkingAntigravityExit = false;
let isScanningForks = false;
let lastFlagsChecked = 0;
let lastForksScan = 0;
const AUTO_ARCHIVE_ENABLED = false;
let lastAutoArchiveTime = 0;
let isAutoArchiving = false;
const transcriptCache = new Map();

// 分支管理与元数据持久化
const metaFilePath = path.join(process.env.USERPROFILE, '.gemini', 'antigravity', 'forks_meta.json');
let cachedForks = {};
let cachedParents = {};

function loadPersistedForks() {
  try {
    if (fs.existsSync(metaFilePath)) {
      const data = JSON.parse(fs.readFileSync(metaFilePath, 'utf8'));
      if (data && data.forks) cachedForks = data.forks;
      if (data && data.parents) cachedParents = data.parents;
    }
  } catch (e) {}
}

function savePersistedForks() {
  try {
    fs.writeFileSync(metaFilePath, JSON.stringify({
      forks: cachedForks,
      parents: cachedParents,
      updatedAt: new Date().toISOString()
    }, null, 2), 'utf8');
  } catch (e) {}
}

loadPersistedForks();

async function scanForks() {
  if (isScanningForks) return;
  isScanningForks = true;

  try {
    const brainDir = path.join(process.env.USERPROFILE, '.gemini', 'antigravity', 'brain');
    if (!fs.existsSync(brainDir)) return;

    const entries = await fs.promises.readdir(brainDir, { withFileTypes: true });
    const activeIds = new Set();
    const convMap = {};
    let parsedCount = 0;

    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const cid = e.name;
      activeIds.add(cid);
      const tPath = path.join(brainDir, cid, '.system_generated', 'logs', 'transcript.jsonl');

      try {
        const tStat = await fs.promises.stat(tPath);
        let item = transcriptCache.get(cid);

        if (!item || item.mtimeMs !== tStat.mtimeMs || item.size !== tStat.size) {
          const dirStat = await fs.promises.stat(path.join(brainDir, cid));
          const content = await fs.promises.readFile(tPath, 'utf8');
          const lines = content.split('\n').filter(Boolean);

          const prompts = [];
          let firstPromptTime = null;

          for (const line of lines) {
            try {
              const o = JSON.parse(line);
              if (o.source === 'USER_EXPLICIT' && o.type === 'USER_INPUT') {
                let text = o.content || '';
                const m = text.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
                if (m) text = m[1].trim();
                if (text) {
                  if (!firstPromptTime) firstPromptTime = o.created_at;
                  prompts.push(text);
                }
              }
            } catch (err) {}
          }

          item = {
            mtimeMs: tStat.mtimeMs,
            size: tStat.size,
            birthtime: dirStat.birthtime.getTime(),
            rootKey: prompts.length > 0 ? ((firstPromptTime || 'unknown') + '::' + prompts[0].slice(0, 40)) : null,
            prompts
          };
          transcriptCache.set(cid, item);

          parsedCount++;
          if (parsedCount % 20 === 0) {
            await new Promise(r => setImmediate(r));
          }
        }

        if (item.prompts.length > 0 && item.rootKey) {
          if (!convMap[item.rootKey]) convMap[item.rootKey] = [];
          convMap[item.rootKey].push({
            convId: cid,
            birthtime: item.birthtime,
            prompts: item.prompts
          });
        }
      } catch (err) {}
    }

    for (const cachedId of transcriptCache.keys()) {
      if (!activeIds.has(cachedId)) {
        transcriptCache.delete(cachedId);
      }
    }

    const forks = {};
    const parents = {};

    for (const [key, group] of Object.entries(convMap)) {
      if (group.length > 1) {
        group.sort((a, b) => a.birthtime - b.birthtime);
        const root = group[0];
        for (let i = 1; i < group.length; i++) {
          const fork = group[i];
          let shared = 0;
          const max = Math.min(root.prompts.length, fork.prompts.length);
          while (shared < max && root.prompts[shared] === fork.prompts[shared]) {
            shared++;
          }
          forks[fork.convId] = {
            parentConvId: root.convId,
            forkRound: shared,
            forkPrompt: fork.prompts[shared - 1] ? fork.prompts[shared - 1].slice(0, 40) : null,
            rootTitle: root.prompts[0].slice(0, 30)
          };

          if (!parents[root.convId]) {
            parents[root.convId] = { forkCount: 0, forks: [] };
          }
          parents[root.convId].forkCount++;
          parents[root.convId].forks.push({
            forkConvId: fork.convId,
            forkRound: shared
          });
        }
      }
    }

    const nextForks = Object.assign({}, cachedForks, forks);
    const nextParents = Object.assign({}, cachedParents, parents);
    const changed = JSON.stringify(nextForks) !== JSON.stringify(cachedForks) ||
                    JSON.stringify(nextParents) !== JSON.stringify(cachedParents);
    cachedForks = nextForks;
    cachedParents = nextParents;
    if (changed) {
      savePersistedForks();
    }
    lastForksScan = Date.now();
    if (parsedCount > 0 || changed) {
      log(`Scanned ${entries.length} convs (updated ${parsedCount}): identified ${Object.keys(cachedForks).length} forks, ${Object.keys(cachedParents).length} parents`);
    }
  } finally {
    isScanningForks = false;
  }
}

// HTTP 单实例锁与健康状态服务 (独占 48899 端口)
const lockServer = http.createServer((req, res) => {
  if (req.url === '/status') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      status: 'ok',
      lastConvId,
      targetUrl: connectedTargetUrl,
      wsConnected: !!(ws && ws.readyState === 1),
      lastPromptsHash,
      forksCount: Object.keys(cachedForks).length,
      parentsCount: Object.keys(cachedParents).length,
      autoArchiveEnabled: AUTO_ARCHIVE_ENABLED
    }));
    return;
  }
  if (req.url === '/forks') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      forks: cachedForks,
      parents: cachedParents
    }));
    return;
  }
  if (req.url === '/eval' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      try {
        const result = await sendCDP('Runtime.evaluate', {
          expression: body,
          returnByValue: true,
          awaitPromise: true
        });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }
  res.writeHead(200);
  res.end('Antigravity Minimap & Fork Daemon Active');
});

lockServer.once('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    process.exit(0);
  }
});
lockServer.listen(48899, '127.0.0.1');

const CSS_STYLES = `
/* 侧边栏分支徽标与主干徽标样式 */
.ag-sidebar-badge-container {
  display: flex !important;
  flex-direction: row !important;
  align-items: center !important;
  width: 100% !important;
  min-width: 0 !important;
}
.ag-sidebar-badge-container > span.truncate {
  flex: 1 1 auto !important;
  min-width: 0 !important;
  overflow: hidden !important;
  text-overflow: ellipsis !important;
  white-space: nowrap !important;
}
.ag-fork-badge {
  background: rgba(168, 85, 247, 0.22) !important;
  color: #c084fc !important;
  border: 1px solid rgba(168, 85, 247, 0.45) !important;
  border-radius: 4px !important;
  padding: 0 5px !important;
  font-size: 10px !important;
  font-weight: 600 !important;
  margin-left: 6px !important;
  display: inline-flex !important;
  align-items: center !important;
  gap: 3px !important;
  vertical-align: middle !important;
  line-height: 16px !important;
  flex-shrink: 0 !important;
  user-select: none !important;
  pointer-events: auto !important;
  cursor: pointer !important;
  transition: all 0.15s ease !important;
}
.ag-fork-badge:hover {
  background: rgba(168, 85, 247, 0.35) !important;
  border-color: rgba(168, 85, 247, 0.7) !important;
  box-shadow: 0 0 8px rgba(168, 85, 247, 0.4) !important;
}
.ag-root-badge {
  background: rgba(59, 130, 246, 0.18) !important;
  color: #60a5fa !important;
  border: 1px solid rgba(59, 130, 246, 0.4) !important;
  border-radius: 4px !important;
  padding: 0 5px !important;
  font-size: 10px !important;
  font-weight: 600 !important;
  margin-left: 6px !important;
  display: inline-flex !important;
  align-items: center !important;
  gap: 3px !important;
  vertical-align: middle !important;
  line-height: 16px !important;
  flex-shrink: 0 !important;
  user-select: none !important;
  pointer-events: auto !important;
  cursor: pointer !important;
  transition: all 0.15s ease !important;
}
.ag-root-badge:hover {
  background: rgba(59, 130, 246, 0.3) !important;
  border-color: rgba(59, 130, 246, 0.65) !important;
  box-shadow: 0 0 8px rgba(59, 130, 246, 0.35) !important;
}

/* 侧边栏行悬停时优雅隐藏分支徽标，让位给原生操作按钮（重命名/删除/置顶/归档），杜绝视觉重叠混淆 */
[data-testid="conversation-row-sidebar"]:hover .ag-fork-badge,
[data-testid="conversation-row-sidebar"]:hover .ag-root-badge,
.agy-sidebar-row:hover .ag-fork-badge,
.agy-sidebar-row:hover .ag-root-badge {
  opacity: 0 !important;
  pointer-events: none !important;
}

/* 专属 Fork 悬浮球 */
#ag-fork-ball {
  position: fixed !important;
  z-index: 999999 !important;
  width: 44px !important;
  height: 44px !important;
  border-radius: 50% !important;
  background: linear-gradient(135deg, #7c3aed, #6366f1) !important;
  color: #ffffff !important;
  border: 1.5px solid rgba(255, 255, 255, 0.28) !important;
  box-shadow: 0 4px 16px rgba(124, 58, 237, 0.38), 0 2px 6px rgba(0, 0, 0, 0.18) !important;
  display: flex !important;
  align-items: center !important;
  justify-content: center !important;
  cursor: grab !important;
  user-select: none !important;
  touch-action: none !important;
  box-sizing: border-box !important;
  transition: transform 0.18s ease, box-shadow 0.18s ease !important;
}
#ag-fork-ball:hover {
  transform: scale(1.08) !important;
  box-shadow: 0 6px 22px rgba(124, 58, 237, 0.52) !important;
}
#ag-fork-ball.dragging {
  cursor: grabbing !important;
  transform: scale(1.12) !important;
  transition: none !important;
}
#ag-fork-ball.loading {
  opacity: 0.78 !important;
  pointer-events: none !important;
}
@keyframes ag-fork-spin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}
#ag-fork-ball.loading svg {
  animation: ag-fork-spin 1s linear infinite !important;
}

/* Fork 工作区选择菜单 */
#ag-fork-menu {
  position: fixed !important;
  z-index: 1000000 !important;
  width: 248px !important;
  padding: 6px !important;
  border-radius: 12px !important;
  background: rgba(24, 24, 30, 0.96) !important;
  color: #f8fafc !important;
  border: 1px solid rgba(168, 85, 247, 0.35) !important;
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.36) !important;
  backdrop-filter: blur(16px) !important;
  -webkit-backdrop-filter: blur(16px) !important;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif !important;
  box-sizing: border-box !important;
}
.ag-fork-menu-header {
  font-size: 11.5px !important;
  font-weight: 600 !important;
  color: #c4b5fd !important;
  padding: 5px 8px 6px !important;
  border-bottom: 1px solid rgba(255, 255, 255, 0.08) !important;
  margin-bottom: 4px !important;
}
.ag-fork-menu-item {
  width: 100% !important;
  text-align: left !important;
  background: transparent !important;
  border: none !important;
  border-radius: 8px !important;
  padding: 7px 9px !important;
  color: #f8fafc !important;
  cursor: pointer !important;
  display: block !important;
  transition: background 0.12s ease !important;
}
.ag-fork-menu-item:hover {
  background: rgba(124, 58, 237, 0.28) !important;
}
.ag-fork-menu-title {
  display: block !important;
  font-size: 12.5px !important;
  font-weight: 600 !important;
  line-height: 1.35 !important;
}
.ag-fork-menu-desc {
  display: block !important;
  font-size: 11px !important;
  color: #94a3b8 !important;
  margin-top: 2px !important;
  line-height: 1.35 !important;
}

/* 注入至消息工具栏的 Fork 图标按钮 */
.ag-injected-fork-btn {
  display: inline-flex !important;
  align-items: center !important;
  justify-content: center !important;
  width: 24px !important;
  height: 24px !important;
  border-radius: 6px !important;
  border: none !important;
  background: transparent !important;
  cursor: pointer !important;
  color: inherit !important;
  opacity: 0.72 !important;
  transition: opacity 0.15s ease, background 0.15s ease !important;
}
.ag-injected-fork-btn:hover {
  opacity: 1 !important;
  background: rgba(128, 128, 128, 0.14) !important;
}

/* 底部状态 Toast */
#ag-fork-toast {
  position: fixed !important;
  z-index: 1000001 !important;
  left: 50% !important;
  bottom: 28px !important;
  transform: translateX(-50%) !important;
  padding: 8px 16px !important;
  border-radius: 999px !important;
  font-size: 13px !important;
  font-weight: 500 !important;
  background: rgba(24, 24, 30, 0.94) !important;
  color: #f8fafc !important;
  border: 1px solid rgba(168, 85, 247, 0.45) !important;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28) !important;
  pointer-events: none !important;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif !important;
}
#ag-fork-toast.is-error {
  border-color: rgba(239, 68, 68, 0.7) !important;
  color: #fecaca !important;
}
`;

function getPort() {
  const activePortFile = path.join(process.env.APPDATA, 'Antigravity', 'DevToolsActivePort');
  if (!fs.existsSync(activePortFile)) return null;
  return fs.readFileSync(activePortFile, 'utf-8').trim().split('\n')[0];
}

function isAntigravityRunning() {
  return new Promise((resolve) => {
    execFile(
      'tasklist',
      ['/FI', 'IMAGENAME eq Antigravity.exe', '/FO', 'CSV', '/NH'],
      { windowsHide: true, timeout: 3000 },
      (err, stdout) => {
        if (err) return resolve(true);
        resolve(/Antigravity\.exe/i.test(stdout || ''));
      }
    );
  });
}

function shutdownDaemon(reason) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  log(`[Lifecycle] Shutting down daemon: ${reason}`);
  if (reconnectTimer) clearTimeout(reconnectTimer);
  if (loopSyncTimer) clearTimeout(loopSyncTimer);
  if (antigravityMonitorTimer) clearInterval(antigravityMonitorTimer);
  loopSyncGen++;
  try { if (ws) ws.close(); } catch (e) {}
  try { lockServer.close(() => process.exit(0)); } catch (e) { process.exit(0); }
  setTimeout(() => process.exit(0), 500).unref();
}

async function checkAntigravityExit(graceMs = 1500) {
  if (isShuttingDown || checkingAntigravityExit) return;
  checkingAntigravityExit = true;
  try {
    if (graceMs > 0) await new Promise(r => setTimeout(r, graceMs));
    if (isShuttingDown) return;
    if (ws && ws.readyState === WebSocket.OPEN) return;
    const alive1 = await isAntigravityRunning();
    if (alive1) return;
    await new Promise(r => setTimeout(r, 1000));
    if (isShuttingDown) return;
    const alive2 = await isAntigravityRunning();
    if (!alive2) {
      shutdownDaemon('Antigravity.exe exited');
    }
  } finally {
    checkingAntigravityExit = false;
  }
}

async function connect() {
  if (isShuttingDown) return;
  const port = getPort();
  if (!port) {
    scheduleReconnect();
    return;
  }

  try {
    const targets = await fetch(`http://127.0.0.1:${port}/json`).then(r => r.json());
    const page =
      targets.find(t => t.type === 'page' && /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//i.test(t.url)) ||
      targets.find(t => t.type === 'page' && !t.url.startsWith('data:') && (t.title || '').includes('Antigravity'));
    if (!page) {
      scheduleReconnect();
      return;
    }

    connectedTargetUrl = page.url;
    ws = new WebSocket(page.webSocketDebuggerUrl);

    ws.onopen = async () => {
      log(`Connected to Antigravity UI: ${page.url}`);
      lastConvId = null;
      lastPromptsHash = '';
      lastFlagsChecked = 0;
      if (loopSyncTimer) {
        clearTimeout(loopSyncTimer);
        loopSyncTimer = null;
      }
      const myGen = ++loopSyncGen;
      loopSync(myGen);
      if (AUTO_ARCHIVE_ENABLED) {
        // 启动 5 秒后执行首轮超期自动归档检测（>7天未置顶会话）
        setTimeout(() => {
          runAutoArchivePass().catch(err => log('Initial auto-archive error:', err));
        }, 5000);
      }
    };

    ws.onclose = () => {
      ws = null;
      connectedTargetUrl = null;
      if (loopSyncTimer) {
        clearTimeout(loopSyncTimer);
        loopSyncTimer = null;
      }
      loopSyncGen++;
      checkAntigravityExit(1500);
      scheduleReconnect();
    };

    ws.onerror = () => {
      ws = null;
      connectedTargetUrl = null;
      if (loopSyncTimer) {
        clearTimeout(loopSyncTimer);
        loopSyncTimer = null;
      }
      loopSyncGen++;
      checkAntigravityExit(1500);
      scheduleReconnect();
    };
  } catch (e) {
    connectedTargetUrl = null;
    scheduleReconnect();
  }
}

function scheduleReconnect() {
  if (isShuttingDown) return;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connect, 2000);
}

function sendCDP(method, params) {
  return new Promise((resolve) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return resolve(null);
    const id = Math.floor(Math.random() * 1000000);
    let resolved = false;

    const onMsg = (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.id === id) {
          resolved = true;
          ws.removeEventListener('message', onMsg);
          resolve(msg.result);
        }
      } catch (e) {}
    };
    ws.addEventListener('message', onMsg);
    try {
      ws.send(JSON.stringify({ id, method, params }));
    } catch (e) {
      resolved = true;
      ws.removeEventListener('message', onMsg);
      return resolve(null);
    }
    setTimeout(() => {
      if (!resolved) {
        resolved = true;
        try { ws.removeEventListener('message', onMsg); } catch(e) {}
        resolve(null);
      }
    }, 4000);
  });
}

// 自动保证原生分叉与分支实验特性的常驻开启与瞬时激活（每次连接轻量执行一次）
async function ensureForkFlags() {
  if (lastFlagsChecked > 0) return;
  lastFlagsChecked = Date.now();

  await sendCDP('Runtime.evaluate', {
    expression: `(() => {
      try {
        if (window.__agFlagsEventDispatched) return;
        const cur = window.localStorage.getItem('jetski.developer.customFlagOverrides');
        let flags = {};
        try { flags = JSON.parse(cur) || {}; } catch(e) {}
        const required = {
          'enable-conversation-forking': true,
          'enable-fork-at-historical-step': true,
          'enable-fork-in-new-worktree': true,
          'enable-conversation-only-revert': true,
          'enable-split-view': true,
          'enable-developer-mode': true
        };
        let changed = false;
        for (const [k, v] of Object.entries(required)) {
          if (flags[k] !== v) {
            flags[k] = v;
            changed = true;
          }
        }
        const val = JSON.stringify(flags);
        if (changed) {
          window.localStorage.setItem('jetski.developer.customFlagOverrides', val);
          window.dispatchEvent(new StorageEvent('storage', {
            key: 'jetski.developer.customFlagOverrides',
            newValue: val,
            storageArea: window.localStorage
          }));
        }
        window.__agFlagsEventDispatched = true;
      } catch(e) {}
    })()`
  });
}

// 计算本地磁盘上会话的最后修改时间（天数）
function getDiskAgeDays(convId) {
  try {
    const transcript = path.join(
      process.env.USERPROFILE,
      '.gemini',
      'antigravity',
      'brain',
      convId,
      '.system_generated',
      'logs',
      'transcript.jsonl'
    );
    if (fs.existsSync(transcript)) {
      return (Date.now() - fs.statSync(transcript).mtimeMs) / (1000 * 60 * 60 * 24);
    }
    const dir = path.join(process.env.USERPROFILE, '.gemini', 'antigravity', 'brain', convId);
    if (fs.existsSync(dir)) {
      return (Date.now() - fs.statSync(dir).mtimeMs) / (1000 * 60 * 60 * 24);
    }
  } catch (e) {}
  return null;
}

// 自动归档超过 7 天的历史会话（全天候严格保护置顶内容与当前激活会话）
async function runAutoArchivePass() {
  if (!AUTO_ARCHIVE_ENABLED) return;
  if (isAutoArchiving) return;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  isAutoArchiving = true;

  try {
    log('[AutoArchive] Starting auto-archive pass for conversations older than 7 days (preserving pinned)...');

    const evalCode = `
      (async () => {
        try {
          const root = document.querySelector('#root') || document.body.firstElementChild;
          if (!root) return { error: 'no_root' };
          const key = Object.keys(root).find(k => k.startsWith('__reactFiber') || k.startsWith('__reactContainer'));
          let fiber = root ? root[key] : null;

          let store = null;
          let agentService = null;

          function scan(f, depth) {
            if (!f || depth > 100) return;
            if (f.memoizedProps) {
              if (!store && f.memoizedProps.store) store = f.memoizedProps.store;
              if (!agentService && f.memoizedProps.agentService) agentService = f.memoizedProps.agentService;
            }
            if (store && agentService) return;
            scan(f.child, depth + 1);
            if (store && agentService) return;
            scan(f.sibling, depth + 1);
          }
          if (fiber) scan(fiber, 0);

          if (!store || !agentService) return { error: 'services_not_found' };

          const state = store.getState();
          const summaries = state?.trajectorySummaries?.summaries || {};
          const pinnedIds = new Set(Object.keys(state?.trajectorySummaries?.indexes?.pinned || {}));
          const currentConvId = (window.location.pathname.split('/c/')[1] || '').split('?')[0];

          const now = Date.now();
          const ms7d = 7 * 24 * 60 * 60 * 1000;
          const candidates = [];

          for (const [id, s] of Object.entries(summaries)) {
            if (!id || pinnedIds.has(id) || id === currentConvId || s.annotations?.archived === true) continue;

            let t = null;
            if (s.lastModifiedTime && s.lastModifiedTime.seconds) t = Number(s.lastModifiedTime.seconds) * 1000;
            else if (s.lastUserInputTime && s.lastUserInputTime.seconds) t = Number(s.lastUserInputTime.seconds) * 1000;
            else if (s.createdTime && s.createdTime.seconds) t = Number(s.createdTime.seconds) * 1000;

            if (t && (now - t) >= ms7d) {
              candidates.push({
                id,
                title: (s.summary || 'Untitled').slice(0, 30),
                ageDays: Number(((now - t) / (24 * 60 * 60 * 1000)).toFixed(1))
              });
            }
          }

          let archivedCount = 0;
          for (const item of candidates) {
            try {
              await agentService.updateConversationAnnotations([item.id], { archived: true }, true);
              archivedCount++;
            } catch(e) {}
          }

          return {
            success: true,
            totalFound: candidates.length,
            archivedCount,
            items: candidates.map(c => ({ id: c.id, title: c.title, ageDays: c.ageDays }))
          };
        } catch(e) {
          return { error: e.message };
        }
      })()
    `;

    const res = await sendCDP('Runtime.evaluate', {
      expression: evalCode,
      returnByValue: true,
      awaitPromise: true
    });

    const info = res?.result?.value;
    if (info && info.success) {
      if (info.items && info.items.length > 0) {
        for (const item of info.items) {
          log(`[AutoArchive] Successfully archived: ${item.id} ("${item.title}", age: ${item.ageDays}d)`);
        }
      }
      log(`[AutoArchive] Auto-archive pass completed: archived ${info.archivedCount} conversations older than 7 days (pinned preserved).`);
    } else {
      log(`[AutoArchive] Pass completed with notice: ${info?.error || 'no_action'}`);
    }
  } catch (e) {
    log('[AutoArchive] Error during pass:', e.message);
  } finally {
    isAutoArchiving = false;
  }
}

// 确保浏览器全局环境与侧边栏徽标常驻运行
async function ensureClientEnvironment() {
  const code = `
    (() => {
      let style = document.getElementById('ag-minimap-style');
      if (!style) {
        style = document.createElement('style');
        style.id = 'ag-minimap-style';
        document.head.appendChild(style);
      }
      const desiredCss = ${JSON.stringify(CSS_STYLES)};
      if (style.textContent !== desiredCss) {
        style.textContent = desiredCss;
      }

      window.__agForksMap = ${JSON.stringify(cachedForks)};
      window.__agParentMap = ${JSON.stringify(Object.fromEntries(Object.entries(cachedParents).map(([k, v]) => [k, v.forkCount])))};

      if (!window.__agSyncSidebarBadges) {
        window.__agSyncSidebarBadges = function() {
          const rows = Array.from(document.querySelectorAll('[data-testid="conversation-row-sidebar"]'));
          if (!rows.length) return;
          const fMap = window.__agForksMap || {};
          const pMap = window.__agParentMap || {};

          rows.forEach(r => {
            const id = r.getAttribute('data-cascade-id');
            if (!id) return;
            const titleSpan = r.querySelector('span.truncate') || r.querySelector('span');
            if (!titleSpan) return;

            const container = titleSpan.parentElement;
            if (!container.classList.contains('ag-sidebar-badge-container')) {
              container.classList.add('ag-sidebar-badge-container');
            }

            const isFork = !!fMap[id];
            const isParent = !!(pMap[id] && pMap[id] > 0);

            let badge = container.querySelector('.ag-fork-badge, .ag-root-badge');

            if (isFork) {
              const info = fMap[id];
              if (!badge || !badge.classList.contains('ag-fork-badge') || badge.dataset.forkRound != String(info.forkRound)) {
                if (badge) badge.remove();
                badge = document.createElement('span');
                badge.className = 'ag-fork-badge';
                badge.dataset.forkRound = String(info.forkRound);
                badge.title = '分支对话 (自第 ' + info.forkRound + ' 轮分叉创建)';
                badge.innerHTML = '<svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="9" r="3"/><path d="M6 9v6"/><path d="M18 9c0 3-3 6-12 6"/></svg> 分支 #' + info.forkRound;
                badge.onclick = (e) => {
                  e.stopPropagation();
                  const a = r.querySelector('a');
                  if (a) a.click();
                };
                container.appendChild(badge);
              }
            } else if (isParent) {
              const count = pMap[id];
              if (!badge || !badge.classList.contains('ag-root-badge') || badge.dataset.count != String(count)) {
                if (badge) badge.remove();
                badge = document.createElement('span');
                badge.className = 'ag-root-badge';
                badge.dataset.count = String(count);
                badge.title = '主干会话 (已有 ' + count + ' 个衍生分支)';
                badge.innerHTML = '📌 主干';
                badge.onclick = (e) => {
                  e.stopPropagation();
                  const a = r.querySelector('a');
                  if (a) a.click();
                };
                container.appendChild(badge);
              }
            } else {
              if (badge) badge.remove();
            }
          });
        };
      }

      window.__agSyncSidebarBadges();
      if (!window.__agSidebarBadgeTimer) {
        window.__agSidebarBadgeTimer = setInterval(window.__agSyncSidebarBadges, 1000);
      }

      // 移除旧版或错误的自愈/观察器，升级至 Fork Engine v2
      if (window.__agForkEngineVersion !== 2) {
        window.__agForkEngineVersion = 2;

        const findServices = () => {
          const rootEl = document.getElementById('root');
          const fKey = rootEl && Object.keys(rootEl).find(k => k.startsWith('__reactFiber$') || k.startsWith('__reactContainer$'));
          if (!fKey) return {};
          const q = [rootEl[fKey]];
          let n = 0;
          let agentService = null, store = null, router = null;
          while (q.length > 0 && n < 1500) {
            const c = q.shift();
            n++;
            if (!c) continue;
            const p = c.memoizedProps;
            if (!agentService) {
              const svc = p?.agentService || p?.value?.agentService;
              if (svc && typeof svc.forkConversation === 'function') agentService = svc;
            }
            if (!store) {
              const st = p?.store || p?.value?.store;
              if (st && typeof st.getState === 'function') store = st;
            }
            if (!router) {
              const rt = p?.router || p?.value?.router;
              if (rt && typeof rt.navigate === 'function') router = rt;
            }
            if (agentService && store && router) break;
            if (c.child) q.push(c.child);
            if (c.sibling) q.push(c.sibling);
          }
          return { agentService, store, router };
        };

        const showToast = (msg, isError = false, durationMs = 2800) => {
          try {
            let toast = document.getElementById('ag-fork-toast');
            if (!toast) {
              toast = document.createElement('div');
              toast.id = 'ag-fork-toast';
              document.body.appendChild(toast);
            }
            toast.className = isError ? 'is-error' : '';
            toast.textContent = msg;
            if (window.__agForkToastTimer) clearTimeout(window.__agForkToastTimer);
            window.__agForkToastTimer = setTimeout(() => {
              const t = document.getElementById('ag-fork-toast');
              if (t) t.remove();
            }, durationMs);
          } catch(e) {}
        };

        const getStepIndexFromToolbar = (tb) => {
          if (!tb) return null;
          try {
            const fKey = Object.keys(tb).find(k => k.startsWith('__reactFiber$'));
            if (!fKey) return null;
            let f = tb[fKey];
            let hops = 0;
            while (f && hops < 15) {
              if (f.memoizedProps && Array.isArray(f.memoizedProps.steps) && f.memoizedProps.steps.length > 0) {
                const lastStep = f.memoizedProps.steps[f.memoizedProps.steps.length - 1];
                const idx = lastStep?.metadata?.sourceTrajectoryStepInfo?.stepIndex;
                if (typeof idx === 'number' && idx >= 0) return idx;
              }
              f = f.return;
              hops++;
            }
          } catch(e) {}
          return null;
        };

        const getLatestStepIndex = (convId, store) => {
          const tbs = Array.from(document.querySelectorAll('[data-testid="cascade-system-message-toolbar"]'));
          for (let i = tbs.length - 1; i >= 0; i--) {
            const idx = getStepIndexFromToolbar(tbs[i]);
            if (typeof idx === 'number' && idx >= 0) return idx;
          }
          try {
            const sc = store?.getState?.()?.trajectorySummaries?.summaries?.[convId]?.stepCount;
            if (typeof sc === 'number' && sc > 0) return sc - 1;
          } catch(e) {}
          return null;
        };

        const closeForkMenu = () => {
          const old = document.getElementById('ag-fork-menu');
          if (old) old.remove();
        };

        const runFork = async ({ stepIndex, targetForkWorkspace = 1, roundHint } = {}) => {
          if (window.__agIsForking) return;
          const convId = (window.location.pathname.split('/c/')[1] || '').split('?')[0] || null;
          if (!convId) {
            showToast('请先打开一个对话再进行分叉', true);
            return;
          }
          const { agentService, store, router } = findServices();
          if (!agentService || typeof agentService.forkConversation !== 'function') {
            showToast('未检测到分叉服务，请刷新窗口后重试', true);
            return;
          }

          window.__agIsForking = true;
          const ballEl = document.getElementById('ag-fork-ball');
          if (ballEl) ballEl.classList.add('loading');
          showToast('正在创建分支对话...', false, 15000);

          try {
            const effectiveStepIndex = (typeof stepIndex === 'number' && stepIndex >= 0)
              ? stepIndex
              : getLatestStepIndex(convId, store);

            try {
              const stepsCount = document.querySelectorAll('[data-testid="user-input-step"]').length;
              window.localStorage.setItem('ag_pending_fork', JSON.stringify({
                fromConvId: convId,
                fromRound: roundHint || stepsCount || 1,
                fromPrompt: '',
                time: Date.now()
              }));
            } catch(err) {}

            const payload = {
              sourceCascadeId: convId,
              targetForkWorkspace
            };
            if (typeof effectiveStepIndex === 'number' && effectiveStepIndex >= 0) {
              payload.forkAtStepIndex = effectiveStepIndex;
            }

            const res = await agentService.forkConversation(payload);
            if (!res || !res.newCascadeId) {
              throw new Error('服务端未返回新分支会话 ID');
            }
            showToast('分支创建成功，正在跳转...');

            if (router && typeof router.navigate === 'function') {
              await router.navigate({
                to: '/c/$cascadeId',
                params: { cascadeId: res.newCascadeId },
                search: (prev) => {
                  const next = { ...(prev || {}) };
                  delete next.q;
                  delete next.focused;
                  delete next.tab;
                  if (res.newProjectId) next.project = res.newProjectId;
                  return next;
                }
              });
            } else {
              const sp = new URLSearchParams(window.location.search);
              sp.delete('q');
              sp.delete('focused');
              sp.delete('tab');
              if (res.newProjectId) sp.set('project', res.newProjectId);
              window.location.href = '/c/' + res.newCascadeId + (sp.toString() ? '?' + sp.toString() : '');
            }
          } catch (err) {
            showToast('分叉失败: ' + (err?.message || String(err)), true, 4000);
          } finally {
            window.__agIsForking = false;
            const b = document.getElementById('ag-fork-ball');
            if (b) b.classList.remove('loading');
          }
        };

        const openForkMenu = (anchorRect, opts = {}) => {
          const existing = document.getElementById('ag-fork-menu');
          if (existing) {
            existing.remove();
            if (opts.toggleIfOpen) return;
          }

          const menu = document.createElement('div');
          menu.id = 'ag-fork-menu';

          const header = document.createElement('div');
          header.className = 'ag-fork-menu-header';
          header.textContent = opts.label || '🌿 分叉当前对话';
          menu.appendChild(header);

          const items = [
            {
              target: 1,
              title: '在当前工作区创建分支',
              desc: '继承历史上下文，在当前项目目录继续（推荐）'
            },
            {
              target: 2,
              title: '在独立工作区创建分支',
              desc: '创建隔离的 Git Worktree 代码副本'
            }
          ];

          items.forEach(item => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'ag-fork-menu-item';
            const t = document.createElement('span');
            t.className = 'ag-fork-menu-title';
            t.textContent = item.title;
            const d = document.createElement('span');
            d.className = 'ag-fork-menu-desc';
            d.textContent = item.desc;
            btn.appendChild(t);
            btn.appendChild(d);
            btn.onclick = (ev) => {
              ev.stopPropagation();
              closeForkMenu();
              runFork({
                stepIndex: opts.stepIndex,
                targetForkWorkspace: item.target,
                roundHint: opts.roundHint
              });
            };
            menu.appendChild(btn);
          });

          document.body.appendChild(menu);

          const menuW = 248;
          const menuH = menu.offsetHeight || 148;
          const winW = window.innerWidth;
          const winH = window.innerHeight;
          let left = anchorRect.left > winW / 2 ? anchorRect.right - menuW : anchorRect.left;
          let top = anchorRect.top > winH / 2 ? anchorRect.top - menuH - 8 : anchorRect.bottom + 8;
          left = Math.min(Math.max(8, left), Math.max(8, winW - menuW - 8));
          top = Math.min(Math.max(8, top), Math.max(8, winH - menuH - 8));
          menu.style.left = left + 'px';
          menu.style.top = top + 'px';
        };

        if (!window.__agForkMenuGlobalHandlers) {
          window.__agForkMenuGlobalHandlers = true;
          document.addEventListener('pointerdown', (e) => {
            const menu = document.getElementById('ag-fork-menu');
            const ball = document.getElementById('ag-fork-ball');
            if (!menu) return;
            if (menu.contains(e.target)) return;
            if (ball && ball.contains(e.target)) return;
            if (e.target && e.target.closest && e.target.closest('.ag-injected-fork-btn')) return;
            menu.remove();
          });
          window.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') closeForkMenu();
          });
        }

        window.__agForkEngine = {
          version: 2,
          findServices,
          getStepIndexFromToolbar,
          getLatestStepIndex,
          openForkMenu,
          closeForkMenu,
          runFork,
          inspect: () => {
            const convId = (window.location.pathname.split('/c/')[1] || '').split('?')[0] || null;
            const { agentService, store, router } = findServices();
            return {
              convId,
              hasAgentServiceFork: !!(agentService && typeof agentService.forkConversation === 'function'),
              hasStore: !!store,
              hasRouterNavigate: !!(router && typeof router.navigate === 'function'),
              latestStepIndex: convId ? getLatestStepIndex(convId, store) : null
            };
          }
        };
      }

      // 每条消息底栏注入专属 Fork 按钮（仅在官方按钮未出现时补齐）
      window.__agInjectToolbarForkButtons = function() {
        const tbs = Array.from(document.querySelectorAll('[data-testid="cascade-system-message-toolbar"]'));
        tbs.forEach((tb, tbIdx) => {
          if (tb.querySelector('[aria-label="Fork Conversation"]') || tb.querySelector('.ag-injected-fork-btn')) return;
          const copyBtn = tb.querySelector('[aria-label="Copy"]');
          if (!copyBtn) return;

          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'agy-button agy-button-icon ag-injected-fork-btn h-6 w-6 shrink-0 flex items-center justify-center rounded-md text-secondary-foreground hover:text-foreground hover:bg-secondary';
          btn.setAttribute('aria-label', 'Fork Conversation (Plugin)');
          btn.title = '从此处分叉对话 (Fork)';
          btn.innerHTML = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="9" r="3"/><path d="M6 9v6"/><path d="M18 9c0 3-3 6-12 6"/></svg>';
          btn.onclick = (e) => {
            e.stopPropagation();
            const stepIndex = window.__agForkEngine?.getStepIndexFromToolbar(tb);
            window.__agForkEngine?.openForkMenu(btn.getBoundingClientRect(), {
              stepIndex,
              label: '🌿 从此处创建分支',
              roundHint: tbIdx + 1,
              toggleIfOpen: true
            });
          };
          copyBtn.insertAdjacentElement('afterend', btn);
        });
      };
      window.__agInjectToolbarForkButtons();

      // 全局汉化与增强底部原生分叉按钮与分支弹出选项
      window.__agEnhanceForkButtons = function() {
        const forkBtns = Array.from(document.querySelectorAll('[aria-label="Fork Conversation"]'));
        forkBtns.forEach(btn => {
          btn.setAttribute('title', '创建新的分支对话 (从此处分叉)');
          const tipId = btn.getAttribute('data-tooltip-id');
          if (tipId) {
            const tipEl = document.getElementById(tipId);
            if (tipEl && (tipEl.innerText.includes('Fork Conversation') || tipEl.innerText.includes('Creating Fork'))) {
              tipEl.innerText = '创建新的分支对话 (从此处分叉)';
            }
          }
        });
        document.querySelectorAll('[data-testid="fork-target-option"]').forEach(el => {
          if (el.innerText.includes('current workspace') && !el.dataset.localized) {
            el.dataset.localized = 'true';
            el.innerHTML = '<span style="font-weight:600;display:block">在当前工作区创建分支</span><span style="font-size:11px;opacity:0.75;display:block;margin-top:2px">继承当前点全部历史并在本项目继续</span>';
          } else if (el.innerText.includes('shared workspace') && !el.dataset.localized) {
            el.dataset.localized = 'true';
            el.innerHTML = '<span style="font-weight:600;display:block">在独立工作区创建分支</span><span style="font-size:11px;opacity:0.75;display:block;margin-top:2px">在共享/隔离工作区中独立探索</span>';
          }
        });
      };
      window.__agEnhanceForkButtons();

      if (!window.__agGlobalForkObserver) {
        let rafPending = false;
        window.__agGlobalForkObserver = new MutationObserver(() => {
          if (rafPending) return;
          rafPending = true;
          requestAnimationFrame(() => {
            rafPending = false;
            if (window.__agInjectToolbarForkButtons) window.__agInjectToolbarForkButtons();
            if (window.__agEnhanceForkButtons) window.__agEnhanceForkButtons();
          });
        });
        window.__agGlobalForkObserver.observe(document.body, { childList: true, subtree: true });
      }

      // 专属 Fork 悬浮球（版本 v2：修复样式、视口边界与真实 forkConversation 调用）
      let existingBall = document.getElementById('ag-fork-ball');
      if (existingBall && existingBall.dataset.ver !== '2') {
        existingBall.remove();
        existingBall = null;
      }
      if (!existingBall) {
        const ball = document.createElement('div');
        ball.id = 'ag-fork-ball';
        ball.dataset.ver = '2';
        ball.title = '一键分叉当前对话 (点击选择分支模式 / 拖拽移动)';
        ball.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="9" r="3"/><path d="M6 9v6"/><path d="M18 9c0 3-3 6-12 6"/></svg>';

        const applySavedOrDefaultPos = () => {
          try {
            const saved = JSON.parse(window.localStorage.getItem('ag_fork_ball_pos') || 'null');
            if (saved && typeof saved.left === 'number' && typeof saved.top === 'number') {
              const clampedLeft = Math.min(Math.max(8, saved.left), Math.max(8, window.innerWidth - 52));
              const clampedTop = Math.min(Math.max(8, saved.top), Math.max(8, window.innerHeight - 52));
              ball.style.right = 'auto';
              ball.style.bottom = 'auto';
              ball.style.left = clampedLeft + 'px';
              ball.style.top = clampedTop + 'px';
              return;
            }
          } catch(e) {}
          ball.style.left = 'auto';
          ball.style.top = 'auto';
          ball.style.right = '24px';
          ball.style.bottom = '110px';
        };
        applySavedOrDefaultPos();

        if (!window.__agForkBallResizeBound) {
          window.__agForkBallResizeBound = true;
          window.addEventListener('resize', () => {
            const b = document.getElementById('ag-fork-ball');
            if (!b || b.style.left === 'auto' || !b.style.left) return;
            const curL = parseFloat(b.style.left);
            const curT = parseFloat(b.style.top);
            if (!Number.isNaN(curL) && !Number.isNaN(curT)) {
              b.style.left = Math.min(Math.max(8, curL), Math.max(8, window.innerWidth - 52)) + 'px';
              b.style.top = Math.min(Math.max(8, curT), Math.max(8, window.innerHeight - 52)) + 'px';
            }
          });
        }

        let isDragging = false, moved = false, startX = 0, startY = 0, origLeft = 0, origTop = 0;
        ball.addEventListener('pointerdown', (e) => {
          if (e.button !== 0 && e.pointerType === 'mouse') return;
          isDragging = true;
          moved = false;
          startX = e.clientX;
          startY = e.clientY;
          const rect = ball.getBoundingClientRect();
          origLeft = rect.left;
          origTop = rect.top;
          ball.style.right = 'auto';
          ball.style.bottom = 'auto';
          ball.style.left = origLeft + 'px';
          ball.style.top = origTop + 'px';
          ball.classList.add('dragging');
          try { ball.setPointerCapture(e.pointerId); } catch(err) {}
        });
        ball.addEventListener('pointermove', (e) => {
          if (!isDragging) return;
          const dx = e.clientX - startX;
          const dy = e.clientY - startY;
          if (Math.abs(dx) > 4 || Math.abs(dy) > 4) moved = true;
          if (moved) {
            const nl = Math.min(Math.max(8, origLeft + dx), Math.max(8, window.innerWidth - 52));
            const nt = Math.min(Math.max(8, origTop + dy), Math.max(8, window.innerHeight - 52));
            ball.style.left = nl + 'px';
            ball.style.top = nt + 'px';
          }
        });
        ball.addEventListener('pointerup', (e) => {
          if (!isDragging) return;
          isDragging = false;
          ball.classList.remove('dragging');
          try { ball.releasePointerCapture(e.pointerId); } catch(err) {}
          if (moved) {
            const rect = ball.getBoundingClientRect();
            try { window.localStorage.setItem('ag_fork_ball_pos', JSON.stringify({ left: rect.left, top: rect.top })); } catch(err) {}
            return;
          }
          window.__agForkEngine?.openForkMenu(ball.getBoundingClientRect(), {
            label: '🌿 分叉当前对话',
            toggleIfOpen: true
          });
        });

        document.body.appendChild(ball);
      }
    })()
  `;
  await sendCDP('Runtime.evaluate', { expression: code });
}

async function loopSync(gen = loopSyncGen) {
  if (isShuttingDown || gen !== loopSyncGen || !ws || ws.readyState !== WebSocket.OPEN) return;

  try {
    await ensureForkFlags();

    // 定期或按需异步增量扫描全量会话分支关系（每 20 秒扫描一次，不阻塞主事件循环）
    if (Date.now() - lastForksScan > 20000 && !isScanningForks) {
      scanForks().catch(err => log('scanForks error:', err.message));
    }

    // 确保侧边栏标记与全局样式常驻
    await ensureClientEnvironment();

    const res = await sendCDP('Runtime.evaluate', {
      expression: '(() => { const r = document.getElementById("ag-minimap-root"); if (r) r.remove(); return { hostname: window.location.hostname, pathname: window.location.pathname, pendingFork: window.localStorage.getItem("ag_pending_fork"), pendingArchive: window.localStorage.getItem("ag_trigger_archive") }; })()',
      returnByValue: true
    });
    const info = res?.result?.value || {};
    if (info.hostname && info.hostname !== '127.0.0.1' && info.hostname !== 'localhost') {
      log(`Wrong CDP page host (${info.hostname}), reconnecting to Antigravity UI...`);
      try { ws.close(); } catch(e) {}
      return;
    }
    const pathname = info.pathname || '';
    const convId = (pathname.split('/c/')[1] || '').split('?')[0] || null;

    // 检查是否有前端手动触发的超期归档请求
    if (info.pendingArchive) {
      try {
        await sendCDP('Runtime.evaluate', { expression: 'window.localStorage.removeItem("ag_trigger_archive")' });
        if (AUTO_ARCHIVE_ENABLED) {
          runAutoArchivePass().catch(err => log('Triggered auto-archive error:', err));
        }
      } catch(e) {}
    }

    // 定期执行超过7天旧会话自动归档（每 5 分钟扫描一次，置顶内容全天候保护）
    if (AUTO_ARCHIVE_ENABLED && Date.now() - lastAutoArchiveTime > 5 * 60 * 1000) {
      lastAutoArchiveTime = Date.now();
      runAutoArchivePass().catch(err => log('Periodic auto-archive error:', err));
    }

    // 检查是否有刚点击分叉按钮产生的待定分支
    if (info.pendingFork && convId) {
      try {
        const pf = JSON.parse(info.pendingFork);
        if (pf && pf.fromConvId && pf.fromConvId !== convId && Date.now() - pf.time < 120000) {
          if (!cachedForks[convId]) {
            cachedForks[convId] = {
              parentConvId: pf.fromConvId,
              forkRound: pf.fromRound,
              forkPrompt: pf.fromPrompt || null,
              rootTitle: ''
            };
            if (!cachedParents[pf.fromConvId]) {
              cachedParents[pf.fromConvId] = { forkCount: 0, forks: [] };
            }
            cachedParents[pf.fromConvId].forkCount++;
            cachedParents[pf.fromConvId].forks.push({
              forkConvId: convId,
              forkRound: pf.fromRound
            });
            savePersistedForks();
            log(`Immediately registered fork ${convId} from ${pf.fromConvId} at round ${pf.fromRound}`);
          }
          await sendCDP('Runtime.evaluate', { expression: 'window.localStorage.removeItem("ag_pending_fork")' });
        }
      } catch(e) {}
    }

    if (convId !== lastConvId) {
      lastConvId = convId;
    }
  } catch (e) {
    log('loopSync error:', e.message);
  }

  if (!isShuttingDown && gen === loopSyncGen && ws && ws.readyState === WebSocket.OPEN) {
    loopSyncTimer = setTimeout(() => loopSync(gen), 600);
  }
}


lockServer.once('listening', () => {
  loadPersistedForks();
  scanForks().catch(() => {});
  connect();
  antigravityMonitorTimer = setInterval(() => {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      checkAntigravityExit(0);
    }
  }, 5000);
});
