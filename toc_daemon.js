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
      wsConnected: !!(ws && ws.readyState === 1),
      lastPromptsHash,
      forksCount: Object.keys(cachedForks).length,
      parentsCount: Object.keys(cachedParents).length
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
#ag-minimap-root {
  position: fixed;
  z-index: 999999;
  user-select: none;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
  touch-action: none;
}

/* 核心可移动悬浮球 */
#ag-minimap-ball {
  width: 44px;
  height: 44px;
  border-radius: 50%;
  background: rgba(22, 25, 33, 0.9);
  backdrop-filter: blur(16px);
  -webkit-backdrop-filter: blur(16px);
  border: 1.5px solid rgba(255, 255, 255, 0.16);
  box-shadow: 0 4px 18px rgba(0, 0, 0, 0.4), inset 0 1px 0 rgba(255, 255, 255, 0.12);
  display: flex;
  align-items: center;
  justify-content: center;
  color: #94a3b8;
  cursor: grab;
  transition: transform 0.18s ease, box-shadow 0.18s ease, border-color 0.18s ease, color 0.18s ease;
  position: relative;
}

#ag-minimap-ball:hover {
  color: #38bdf8;
  border-color: rgba(56, 189, 248, 0.5);
  box-shadow: 0 6px 24px rgba(14, 165, 233, 0.35), inset 0 1px 0 rgba(255, 255, 255, 0.2);
  transform: scale(1.08);
}

#ag-minimap-ball.dragging {
  cursor: grabbing !important;
  transform: scale(1.12) !important;
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.6) !important;
  border-color: #38bdf8 !important;
  color: #38bdf8 !important;
  transition: none !important;
}

#ag-minimap-ball.open {
  border-color: #38bdf8;
  color: #38bdf8;
  background: rgba(15, 23, 42, 0.95);
  box-shadow: 0 0 20px rgba(56, 189, 248, 0.4);
}

/* 悬浮球右上角提问轮数徽标 */
.ag-minimap-ball-badge {
  position: absolute;
  top: -4px;
  right: -6px;
  background: #2563eb;
  color: #ffffff;
  font-size: 10px;
  font-weight: 700;
  line-height: 1;
  padding: 2.5px 5.5px;
  border-radius: 10px;
  border: 1.5px solid #0f172a;
  box-shadow: 0 2px 6px rgba(0, 0, 0, 0.45);
  pointer-events: none;
  letter-spacing: -0.2px;
}

.ag-minimap-ball-badge.is-branch {
  background: #a855f7 !important;
  box-shadow: 0 2px 8px rgba(168, 85, 247, 0.5) !important;
}

/* 展开的目录卡片 */
#ag-minimap-card {
  display: none;
  position: absolute;
  width: 360px;
  max-height: 520px;
  background: rgba(20, 23, 31, 0.96);
  backdrop-filter: blur(24px);
  -webkit-backdrop-filter: blur(24px);
  border: 1px solid rgba(255, 255, 255, 0.16);
  border-radius: 16px;
  box-shadow: 0 16px 45px rgba(0, 0, 0, 0.7);
  padding: 12px 10px;
  box-sizing: border-box;
  flex-direction: column;
  gap: 8px;
  z-index: 1000000;
  animation: agFadeIn 0.18s ease forwards;
}

#ag-minimap-card.open {
  display: flex !important;
}

@keyframes agFadeIn {
  from { opacity: 0; transform: scale(0.96); }
  to { opacity: 1; transform: scale(1); }
}

.ag-minimap-card-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 2px 4px 6px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  font-size: 12px;
  color: #cbd5e1;
  font-weight: 600;
}

.ag-minimap-header-left {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1;
  min-width: 0;
}

.ag-minimap-header-title {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.ag-minimap-header-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}

.ag-minimap-close-btn {
  background: transparent;
  border: none;
  color: #64748b;
  cursor: pointer;
  padding: 2px 6px;
  border-radius: 6px;
  font-size: 14px;
  line-height: 1;
  transition: all 0.15s ease;
}
.ag-minimap-close-btn:hover {
  background: rgba(255, 255, 255, 0.1);
  color: #e2e8f0;
}

.ag-minimap-card-badge {
  background: rgba(74, 222, 128, 0.15);
  color: #4ade80;
  padding: 2px 8px;
  border-radius: 10px;
  font-size: 10px;
  font-weight: 600;
  white-space: nowrap;
}

.ag-minimap-archive-btn {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 10.5px;
  padding: 2px 7px;
  border-radius: 9999px;
  background: rgba(255, 255, 255, 0.08);
  color: #94a3b8;
  border: 1px solid rgba(255, 255, 255, 0.14);
  cursor: pointer;
  white-space: nowrap;
  transition: all 0.15s ease;
}
.ag-minimap-archive-btn:hover {
  background: rgba(255, 255, 255, 0.18);
  color: #f1f5f9;
  border-color: rgba(255, 255, 255, 0.28);
}
.ag-minimap-archive-btn:disabled {
  opacity: 0.6;
  cursor: default;
}

.ag-minimap-search-box {
  position: relative;
  width: 100%;
  box-sizing: border-box;
}

.ag-minimap-search-input {
  width: 100%;
  box-sizing: border-box;
  background: rgba(15, 17, 23, 0.7);
  border: 1px solid rgba(255, 255, 255, 0.1);
  border-radius: 8px;
  padding: 6px 10px 6px 28px;
  color: #f1f5f9;
  font-size: 12px;
  outline: none;
  transition: border-color 0.15s ease, background 0.15s ease;
}
.ag-minimap-search-input:focus {
  border-color: #38bdf8;
  background: rgba(15, 17, 23, 0.95);
}
.ag-minimap-search-icon {
  position: absolute;
  left: 8px;
  top: 50%;
  transform: translateY(-50%);
  color: #64748b;
  pointer-events: none;
}

.ag-minimap-card-list {
  overflow-y: auto;
  max-height: 420px;
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding-right: 2px;
}
.ag-minimap-card-list::-webkit-scrollbar {
  width: 5px;
}
.ag-minimap-card-list::-webkit-scrollbar-thumb {
  background: rgba(255, 255, 255, 0.2);
  border-radius: 3px;
}

/* 分支专属分界线 */
.ag-minimap-branch-divider {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 4px 4px;
  margin: 3px 0 2px;
  user-select: none;
}
.ag-minimap-branch-divider-line {
  flex: 1;
  height: 1px;
  background: rgba(168, 85, 247, 0.35);
}
.ag-minimap-branch-divider-tag {
  font-size: 10px;
  font-weight: 600;
  color: #c084fc;
  background: rgba(168, 85, 247, 0.16);
  border: 1px solid rgba(168, 85, 247, 0.4);
  padding: 1px 7px;
  border-radius: 6px;
  white-space: nowrap;
}

/* 普通行：文字浅、半透明 */
.ag-minimap-row {
  padding: 7px 10px;
  font-size: 12.5px;
  line-height: 1.4;
  border-radius: 8px;
  cursor: pointer;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  display: flex;
  align-items: center;
  gap: 7px;
  box-sizing: border-box;
  width: 100%;
  transition: all 0.12s ease;
  color: #94a3b8;
  opacity: 0.7;
  background: transparent;
  border-left: 3px solid transparent;
}

/* 选中行/当前悬停行：颜色深、加重底色、纯白明亮高亮 */
.ag-minimap-row:hover, .ag-minimap-row.active {
  color: #ffffff !important;
  opacity: 1 !important;
  background: rgba(74, 222, 128, 0.16) !important;
  border-left: 3px solid #4ade80 !important;
  padding-left: 12px;
}

/* 分支提问行样式 */
.ag-minimap-row.is-branch {
  border-left: 3px solid rgba(168, 85, 247, 0.35);
}
.ag-minimap-row.is-branch .ag-minimap-row-idx {
  color: #c084fc;
}
.ag-minimap-row.is-branch:hover, .ag-minimap-row.is-branch.active {
  background: rgba(168, 85, 247, 0.18) !important;
  border-left: 3px solid #c084fc !important;
  color: #ffffff !important;
}

/* 点击定位加载中状态 */
.ag-minimap-row.loading {
  color: #60a5fa !important;
  opacity: 1 !important;
  background: rgba(37, 99, 235, 0.22) !important;
  border-left: 3px solid #3b82f6 !important;
  padding-left: 12px;
}

.ag-minimap-row-idx {
  font-size: 11px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  color: #64748b;
  min-width: 18px;
  flex-shrink: 0;
}
.ag-minimap-row:hover .ag-minimap-row-idx, .ag-minimap-row.active .ag-minimap-row-idx {
  color: #4ade80;
  font-weight: 600;
}

.ag-minimap-row-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex-grow: 1;
}

/* 灵动分叉小胶囊按钮（对标 Gemini 网页版一键分叉） */
.ag-minimap-row-fork {
  display: none;
  align-items: center;
  gap: 3px;
  padding: 2px 7px;
  font-size: 11px;
  font-weight: 500;
  color: #cbd5e1;
  background: rgba(255, 255, 255, 0.1);
  border: 1px solid rgba(255, 255, 255, 0.18);
  border-radius: 6px;
  cursor: pointer;
  transition: all 0.15s ease;
  flex-shrink: 0;
}
.ag-minimap-row:hover .ag-minimap-row-fork {
  display: inline-flex !important;
}
.ag-minimap-row-fork:hover {
  color: #ffffff !important;
  background: #2563eb !important;
  border-color: #60a5fa !important;
  box-shadow: 0 0 10px rgba(59, 130, 246, 0.55);
  transform: scale(1.04);
}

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
  position: fixed;
  z-index: 999999;
  width: 44px;
  height: 44px;
  border-radius: 50%;
  background: rgba(22, 25, 33, 0.92);
  backdrop-filter: blur(16px);
  -webkit-backdrop-filter: blur(16px);
  border: 1.5px solid rgba(168, 85, 247, 0.45);
  box-shadow: 0 4px 18px rgba(0, 0, 0, 0.42), 0 0 12px rgba(168, 85, 247, 0.25);
  display: flex;
  align-items: center;
  justify-content: center;
  color: #c084fc;
  cursor: grab;
  user-select: none;
  touch-action: none;
  transition: transform 0.18s ease, box-shadow 0.18s ease, border-color 0.18s ease, color 0.18s ease;
}
#ag-fork-ball:hover {
  color: #e9d5ff;
  border-color: rgba(192, 132, 252, 0.85);
  box-shadow: 0 6px 24px rgba(168, 85, 247, 0.45);
  transform: scale(1.08);
}
#ag-fork-ball.dragging {
  cursor: grabbing !important;
  transform: scale(1.12) !important;
  transition: none !important;
}
`;

const FORK_SVG = `<svg viewBox="0 -960 960 960" width="12" height="12" fill="currentColor"><path d="M530-140V-290.77q-18.77-68.62-66-101.81T360.85-425.77q-16.39,0-33.15,1.88t-32.77,4.65l73.39,74l-42.15,42.15L180-449.23L326.15-595.38l42.15,42.15l-73.39,74q14.77-2.77 30.54-4.15t32.92-1.38q49.39,0 93.96,18.69T530-407.54V-704.69l-74,74l-42.15-42.77L560-819.61L706.15-673.46L664-631.31l-74-73.39V-140H530Z"/></svg> <span>分叉</span>`;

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
    const page = targets.find(t => t.type === 'page');
    if (!page) {
      scheduleReconnect();
      return;
    }

    ws = new WebSocket(page.webSocketDebuggerUrl);

    ws.onopen = async () => {
      log('Antigravity Enhanced Daemon connected');
      lastConvId = null;
      lastPromptsHash = '';
      lastFlagsChecked = 0;
      if (loopSyncTimer) {
        clearTimeout(loopSyncTimer);
        loopSyncTimer = null;
      }
      const myGen = ++loopSyncGen;
      loopSync(myGen);
      // 启动 5 秒后执行首轮超期自动归档检测（>7天未置顶会话）
      setTimeout(() => {
        runAutoArchivePass().catch(err => log('Initial auto-archive error:', err));
      }, 5000);
    };

    ws.onclose = () => {
      ws = null;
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
      if (loopSyncTimer) {
        clearTimeout(loopSyncTimer);
        loopSyncTimer = null;
      }
      loopSyncGen++;
      checkAntigravityExit(1500);
      scheduleReconnect();
    };
  } catch (e) {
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

// 自动保证原生分叉与分支实验特性的常驻开启与瞬时激活
async function ensureForkFlags() {
  const now = Date.now();
  if (now - lastFlagsChecked < 4000) return;
  lastFlagsChecked = now;

  await sendCDP('Runtime.evaluate', {
    expression: `(() => {
      try {
        const cur = window.localStorage.getItem('jetski.developer.customFlagOverrides');
        let flags = {};
        try { flags = JSON.parse(cur) || {}; } catch(e) {}
        let changed = false;
        const required = {
          'enable-conversation-forking': true,
          'enable-fork-at-historical-step': true,
          'enable-fork-in-new-worktree': true,
          'enable-conversation-only-revert': true,
          'enable-split-view': true,
          'enable-developer-mode': true
        };
        for (const [k, v] of Object.entries(required)) {
          if (flags[k] !== v) {
            flags[k] = v;
            changed = true;
          }
        }
        const toolbars = document.querySelectorAll('[data-testid="cascade-system-message-toolbar"]');
        const forkBtns = document.querySelectorAll('[aria-label="Fork Conversation"]');
        const needsSync = changed || (toolbars.length > 0 && forkBtns.length === 0) || !window.__agFlagsEventDispatched;

        if (needsSync) {
          const val = JSON.stringify(flags);
          window.localStorage.setItem('jetski.developer.customFlagOverrides', val);
          window.dispatchEvent(new StorageEvent('storage', {
            key: 'jetski.developer.customFlagOverrides',
            newValue: val,
            storageArea: window.localStorage
          }));
          // Antigravity 新版改用 core.storageService (usePersistentState) 监听特性开关
          try {
            const rootEl = document.getElementById('root');
            const fKey = rootEl && Object.keys(rootEl).find(k => k.startsWith('__reactFiber$') || k.startsWith('__reactContainer$'));
            if (fKey) {
              const q = [rootEl[fKey]];
              let n = 0;
              while (q.length > 0 && n < 15000) {
                const c = q.shift();
                n++;
                if (!c) continue;
                const ss = c.memoizedProps?.value?.core?.storageService || c.memoizedProps?.value?.storageService;
                if (ss && typeof ss.store === 'function') {
                  ss.store('jetski.developer.customFlagOverrides', val);
                  if (typeof ss.notify === 'function') {
                    ss.notify({ 'jetski.developer.customFlagOverrides': val });
                  }
                  break;
                }
                if (c.child) q.push(c.child);
                if (c.sibling) q.push(c.sibling);
              }
            }
          } catch(e2) {}
          window.__agFlagsEventDispatched = true;
        }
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
        style.textContent = ${JSON.stringify(CSS_STYLES)};
        document.head.appendChild(style);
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

      // 实时自愈分叉特性标记，确保底栏 Fork 按钮始终就绪
      if (!window.__agEnsureForkFlags) {
        window.__agEnsureForkFlags = function() {
          try {
            const required = {
              'enable-conversation-forking': true,
              'enable-fork-at-historical-step': true,
              'enable-fork-in-new-worktree': true,
              'enable-conversation-only-revert': true,
              'enable-split-view': true,
              'enable-developer-mode': true
            };
            const cur = window.localStorage.getItem('jetski.developer.customFlagOverrides');
            let flags = {};
            try { flags = JSON.parse(cur) || {}; } catch(e) {}
            let changed = false;
            for (const [k, v] of Object.entries(required)) {
              if (flags[k] !== v) {
                flags[k] = v;
                changed = true;
              }
            }
            const toolbars = document.querySelectorAll('[data-testid="cascade-system-message-toolbar"]');
            const forkBtns = document.querySelectorAll('[aria-label="Fork Conversation"]');
            const needsSync = changed || (toolbars.length > 0 && forkBtns.length === 0) || !window.__agFlagsEventDispatched;
            if (needsSync) {
              const val = JSON.stringify(flags);
              window.localStorage.setItem('jetski.developer.customFlagOverrides', val);
              window.dispatchEvent(new StorageEvent('storage', {
                key: 'jetski.developer.customFlagOverrides',
                newValue: val,
                storageArea: window.localStorage
              }));
              window.__agFlagsEventDispatched = true;
            }
          } catch(e) {}
        };
      }
      window.__agEnsureForkFlags();

      // 全局汉化与增强底部原生分叉按钮与分支弹出选项
      if (!window.__agEnhanceForkButtons) {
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
      }
      window.__agEnhanceForkButtons();

      if (!window.__agGlobalForkObserver) {
        window.__agGlobalForkObserver = new MutationObserver(() => {
          if (window.__agEnsureForkFlags) window.__agEnsureForkFlags();
          if (window.__agEnhanceForkButtons) window.__agEnhanceForkButtons();
        });
        window.__agGlobalForkObserver.observe(document.body, { childList: true, subtree: true });
      }

      // 专属 Fork 悬浮球：独立于官方特性开关，随时一键分叉当前会话
      if (!document.getElementById('ag-fork-ball')) {
        const ball = document.createElement('div');
        ball.id = 'ag-fork-ball';
        ball.title = '一键分叉当前对话 (可拖拽移动)';
        ball.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="9" r="3"/><path d="M6 9v6"/><path d="M18 9c0 3-3 6-12 6"/></svg>';

        let pos = { right: 24, bottom: 90 };
        try {
          const saved = JSON.parse(window.localStorage.getItem('ag_fork_ball_pos') || 'null');
          if (saved && typeof saved.left === 'number' && typeof saved.top === 'number') {
            ball.style.left = Math.min(Math.max(8, saved.left), window.innerWidth - 52) + 'px';
            ball.style.top = Math.min(Math.max(8, saved.top), window.innerHeight - 52) + 'px';
          } else {
            ball.style.right = pos.right + 'px';
            ball.style.bottom = pos.bottom + 'px';
          }
        } catch(e) {
          ball.style.right = '24px';
          ball.style.bottom = '90px';
        }

        let isDragging = false, moved = false, startX = 0, startY = 0, origLeft = 0, origTop = 0;
        ball.addEventListener('pointerdown', (e) => {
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
          ball.setPointerCapture(e.pointerId);
        });
        ball.addEventListener('pointermove', (e) => {
          if (!isDragging) return;
          const dx = e.clientX - startX;
          const dy = e.clientY - startY;
          if (Math.abs(dx) > 4 || Math.abs(dy) > 4) moved = true;
          if (moved) {
            const nl = Math.min(Math.max(8, origLeft + dx), window.innerWidth - 52);
            const nt = Math.min(Math.max(8, origTop + dy), window.innerHeight - 52);
            ball.style.left = nl + 'px';
            ball.style.top = nt + 'px';
          }
        });
        ball.addEventListener('pointerup', async (e) => {
          if (!isDragging) return;
          isDragging = false;
          ball.classList.remove('dragging');
          try { ball.releasePointerCapture(e.pointerId); } catch(err) {}
          if (moved) {
            const rect = ball.getBoundingClientRect();
            try { window.localStorage.setItem('ag_fork_ball_pos', JSON.stringify({ left: rect.left, top: rect.top })); } catch(err) {}
            return;
          }

          // 点击触发分叉
          const convId = (window.location.pathname.split('/c/')[1] || '').split('?')[0] || null;
          if (convId) {
            try {
              const steps = document.querySelectorAll('[data-testid="user-input-step"]').length;
              window.localStorage.setItem('ag_pending_fork', JSON.stringify({
                fromConvId: convId,
                fromRound: steps || 1,
                fromPrompt: '',
                time: Date.now()
              }));
            } catch(err) {}
          }

          // 1. 优先点击页面上已渲染的原生分叉按钮
          const nativeBtns = Array.from(document.querySelectorAll('[aria-label="Fork Conversation"]'));
          if (nativeBtns.length > 0) {
            const target = nativeBtns[nativeBtns.length - 1];
            target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
            target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
            return;
          }

          // 2. 若原生按钮未渲染，直接通过 React Fiber 调用 agentService.forkConversation
          try {
            const rootEl = document.getElementById('root');
            const fKey = rootEl && Object.keys(rootEl).find(k => k.startsWith('__reactFiber$') || k.startsWith('__reactContainer$'));
            if (fKey) {
              const q = [rootEl[fKey]];
              let n = 0;
              let agentSvc = null;
              while (q.length > 0 && n < 500) {
                const c = q.shift(); n++;
                if (!c) continue;
                const svc = c.memoizedProps?.agentService || c.memoizedProps?.value?.agentService;
                if (svc && typeof svc.forkConversation === 'function') {
                  agentSvc = svc;
                  break;
                }
                if (c.child) q.push(c.child);
                if (c.sibling) q.push(c.sibling);
              }
              if (agentSvc && convId) {
                await agentSvc.forkConversation(convId);
              }
            }
          } catch(err) {}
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
      expression: '(() => { const r = document.getElementById("ag-minimap-root"); if (r) r.remove(); return { pathname: window.location.pathname, pendingFork: window.localStorage.getItem("ag_pending_fork"), pendingArchive: window.localStorage.getItem("ag_trigger_archive") }; })()',
      returnByValue: true
    });
    const info = res?.result?.value || {};
    const pathname = info.pathname || '';
    const convId = (pathname.split('/c/')[1] || '').split('?')[0] || null;

    // 检查是否有前端手动触发的超期归档请求
    if (info.pendingArchive) {
      try {
        await sendCDP('Runtime.evaluate', { expression: 'window.localStorage.removeItem("ag_trigger_archive")' });
        runAutoArchivePass().catch(err => log('Triggered auto-archive error:', err));
      } catch(e) {}
    }

    // 定期执行超过7天旧会话自动归档（每 5 分钟扫描一次，置顶内容全天候保护）
    if (Date.now() - lastAutoArchiveTime > 5 * 60 * 1000) {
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

async function renderCleanMinimap(convId, prompts, forkInfo, parentInfo) {
  if (!prompts || prompts.length === 0) {
    await sendCDP('Runtime.evaluate', {
      expression: `(() => { const r = document.getElementById('ag-minimap-root'); if (r) r.remove(); })()`
    });
    return;
  }

  const code = `
    (() => {
      const currentConvId = ${JSON.stringify(convId)};
      const promptsData = ${JSON.stringify(prompts)};
      const currentForkInfo = ${JSON.stringify(forkInfo)};
      const currentParentInfo = ${JSON.stringify(parentInfo)};

      // 1. 样式表注入与更新（确保仅初始化一次，防止每帧重绘闪烁）
      let style = document.getElementById('ag-minimap-style');
      if (!style) {
        style = document.createElement('style');
        style.id = 'ag-minimap-style';
        style.textContent = ${JSON.stringify(CSS_STYLES)};
        document.head.appendChild(style);
      }

      // 2. 根结构挂载与悬浮球/卡片初始化
      let root = document.getElementById('ag-minimap-root');
      if (root) root.remove();

      root = document.createElement('div');
      root.id = 'ag-minimap-root';
      root.dataset.convId = currentConvId;

      // 核心悬浮球
      const ball = document.createElement('div');
      ball.id = 'ag-minimap-ball';
      ball.title = '提问导航与分支管理 (点击展开/拖拽移动)';
      ball.innerHTML =
        '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">' +
          '<line x1="4" y1="6" x2="20" y2="6"></line>' +
          '<line x1="4" y1="12" x2="14" y2="12"></line>' +
          '<line x1="4" y1="18" x2="18" y2="18"></line>' +
          '<circle cx="18" cy="12" r="2.2" fill="currentColor"></circle>' +
        '</svg>' +
        '<span class="ag-minimap-ball-badge' + (currentForkInfo ? ' is-branch' : '') + '">' + promptsData.length + '</span>';

      // 展开的导航卡片
      const card = document.createElement('div');
      card.id = 'ag-minimap-card';

      const archiveBtnHtml = '<button class="ag-minimap-archive-btn" id="ag-btn-auto-archive" title="自动归档超过7天的旧会话 (置顶内容受保护保留)">📦 归档>7d</button>';
      let headerTitleHtml = '<div class="ag-minimap-header-left">' +
        '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 6h16M4 12h10M4 18h14"/></svg>' +
        '<span class="ag-minimap-header-title">提问导航与分支管理</span></div>';
      let headerBadgeHtml = '<div class="ag-minimap-header-actions">' +
        archiveBtnHtml +
        '<span class="ag-minimap-card-badge">' + promptsData.length + ' 轮提问</span>' +
        '<button class="ag-minimap-close-btn" title="收起目录">✕</button></div>';

      if (currentForkInfo) {
        headerTitleHtml = '<div class="ag-minimap-header-left">' +
          '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#c084fc" stroke-width="2.5"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="9" r="3"/><path d="M6 9v6"/><path d="M18 9c0 3-3 6-12 6"/></svg>' +
          '<span class="ag-minimap-header-title" style="color:#c084fc">分支 (#' + currentForkInfo.forkRound + ' 起)</span></div>';
        headerBadgeHtml = '<div class="ag-minimap-header-actions">' +
          archiveBtnHtml +
          '<span class="ag-minimap-card-badge" style="background:rgba(168,85,247,0.18);color:#c084fc;border:1px solid rgba(168,85,247,0.4)">' +
          promptsData.length + ' 轮</span>' +
          '<button class="ag-minimap-close-btn" title="收起目录">✕</button></div>';
      } else if (currentParentInfo && currentParentInfo.forkCount > 0) {
        headerTitleHtml = '<div class="ag-minimap-header-left">' +
          '<span class="ag-minimap-header-title" style="color:#60a5fa">📌 主干 (' + currentParentInfo.forkCount + ' 个分支)</span></div>';
        headerBadgeHtml = '<div class="ag-minimap-header-actions">' +
          archiveBtnHtml +
          '<span class="ag-minimap-card-badge" style="background:rgba(59,130,246,0.18);color:#60a5fa;border:1px solid rgba(59,130,246,0.4)">' +
          promptsData.length + ' 轮</span>' +
          '<button class="ag-minimap-close-btn" title="收起目录">✕</button></div>';
      }

      card.innerHTML =
        '<div class="ag-minimap-card-header">' + headerTitleHtml + headerBadgeHtml + '</div>' +
        '<div class="ag-minimap-search-box">' +
          '<svg class="ag-minimap-search-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>' +
          '<input type="text" class="ag-minimap-search-input" placeholder="搜索提问 (共 ' + promptsData.length + ' 轮)..." />' +
        '</div>' +
        '<div id="ag-minimap-items" class="ag-minimap-card-list"></div>';

      root.appendChild(ball);
      root.appendChild(card);
      document.body.appendChild(root);

      const listEl = card.querySelector('#ag-minimap-items');

      // 恢复记忆的悬浮球位置或赋初始位置
      function restoreBallPosition() {
        let left, top;
        try {
          const saved = JSON.parse(window.localStorage.getItem('ag_minimap_ball_pos'));
          if (saved && typeof saved.left === 'number' && typeof saved.top === 'number') {
            left = saved.left;
            top = saved.top;
          }
        } catch(e) {}

        const maxLeft = Math.max(10, window.innerWidth - 56);
        const maxTop = Math.max(10, window.innerHeight - 56);

        if (typeof left !== 'number' || typeof top !== 'number') {
          // 默认居右侧偏下位置，既不遮挡右侧按钮，也不遮挡正文
          left = window.innerWidth - 60;
          top = Math.max(80, window.innerHeight - 150);
        } else {
          left = Math.max(8, Math.min(maxLeft, left));
          top = Math.max(8, Math.min(maxTop, top));
        }

        root.style.left = left + 'px';
        root.style.top = top + 'px';
        root.style.right = 'auto';
        root.style.bottom = 'auto';
        root.style.transform = 'none';
      }
      restoreBallPosition();

      // 智能根据悬浮球当前屏幕坐标调整卡片弹出方向与位置，保证永不超出屏幕边界
      function updateCardPosition() {
        const rootRect = root.getBoundingClientRect();
        const cardHeight = Math.min(520, card.offsetHeight || 420);

        if (rootRect.left > window.innerWidth / 2) {
          card.style.right = '54px';
          card.style.left = 'auto';
        } else {
          card.style.left = '54px';
          card.style.right = 'auto';
        }

        const idealTop = - (cardHeight / 2) + 22;
        const absTop = rootRect.top + idealTop;
        const absBottom = absTop + cardHeight;

        if (absTop < 14) {
          card.style.top = (14 - rootRect.top) + 'px';
          card.style.bottom = 'auto';
          card.style.transform = 'none';
        } else if (absBottom > window.innerHeight - 14) {
          card.style.top = 'auto';
          card.style.bottom = (rootRect.bottom - (window.innerHeight - 14)) + 'px';
          card.style.transform = 'none';
        } else {
          card.style.top = '50%';
          card.style.bottom = 'auto';
          card.style.transform = 'translateY(-50%)';
        }
      }

      window.addEventListener('resize', () => {
        restoreBallPosition();
        if (card.classList.contains('open')) updateCardPosition();
      }, { passive: true });

      // 拖拽与点击交互逻辑
      let isPointerDown = false;
      let isDragging = false;
      let dragStartX = 0, dragStartY = 0;
      let initLeft = 0, initTop = 0;
      let movedDist = 0;

      ball.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        isPointerDown = true;
        isDragging = false;
        movedDist = 0;
        dragStartX = e.clientX;
        dragStartY = e.clientY;
        const rect = root.getBoundingClientRect();
        initLeft = rect.left;
        initTop = rect.top;
        try { ball.setPointerCapture(e.pointerId); } catch(err) {}
      });

      ball.addEventListener('pointermove', (e) => {
        if (!isPointerDown) return;
        const dx = e.clientX - dragStartX;
        const dy = e.clientY - dragStartY;
        movedDist = Math.hypot(dx, dy);

        if (!isDragging && movedDist > 4) {
          isDragging = true;
          ball.classList.add('dragging');
        }

        if (isDragging) {
          let newLeft = initLeft + dx;
          let newTop = initTop + dy;
          newLeft = Math.max(8, Math.min(window.innerWidth - 52, newLeft));
          newTop = Math.max(8, Math.min(window.innerHeight - 52, newTop));
          root.style.left = newLeft + 'px';
          root.style.top = newTop + 'px';
          if (card.classList.contains('open')) updateCardPosition();
        }
      });

      const handlePointerUp = (e) => {
        if (!isPointerDown) return;
        isPointerDown = false;
        ball.classList.remove('dragging');
        try { ball.releasePointerCapture(e.pointerId); } catch(err) {}

        if (isDragging) {
          const rect = root.getBoundingClientRect();
          window.localStorage.setItem('ag_minimap_ball_pos', JSON.stringify({ left: rect.left, top: rect.top }));
          setTimeout(() => { isDragging = false; }, 60);
        } else {
          toggleCard();
        }
      };

      ball.addEventListener('pointerup', handlePointerUp);
      ball.addEventListener('pointercancel', handlePointerUp);

      function toggleCard() {
        const isOpen = card.classList.contains('open');
        if (isOpen) {
          card.classList.remove('open');
          ball.classList.remove('open');
        } else {
          card.classList.add('open');
          ball.classList.add('open');
          updateCardPosition();
          setTimeout(() => {
            const activeRow = listEl.querySelector('.ag-minimap-row.active');
            if (activeRow) {
              activeRow.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
            }
            const searchInput = card.querySelector('.ag-minimap-search-input');
            if (searchInput && promptsData.length > 8) searchInput.focus();
          }, 50);
        }
      }

      // 手动触发超期自动归档按钮
      const archiveBtn = card.querySelector('#ag-btn-auto-archive');
      if (archiveBtn) {
        archiveBtn.onclick = (e) => {
          e.stopPropagation();
          archiveBtn.innerText = '⏳ 归档中...';
          archiveBtn.disabled = true;
          window.localStorage.setItem('ag_trigger_archive', Date.now());
          setTimeout(() => {
            archiveBtn.innerText = '✓ 归档完毕';
            setTimeout(() => {
              archiveBtn.innerText = '📦 归档>7d';
              archiveBtn.disabled = false;
            }, 3000);
          }, 1600);
        };
      }

      // 卡片关闭按钮
      const closeBtn = card.querySelector('.ag-minimap-close-btn');
      if (closeBtn) {
        closeBtn.onclick = (e) => {
          e.stopPropagation();
          card.classList.remove('open');
          ball.classList.remove('open');
        };
      }

      // 点击外部关闭卡片
      document.addEventListener('pointerdown', (e) => {
        if (!root.contains(e.target) && card.classList.contains('open')) {
          card.classList.remove('open');
          ball.classList.remove('open');
        }
      });

      // Escape 按键关闭卡片
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && card.classList.contains('open')) {
          card.classList.remove('open');
          ball.classList.remove('open');
        }
      });

      // 搜索实时过滤
      const searchInput = card.querySelector('.ag-minimap-search-input');
      if (searchInput) {
        searchInput.addEventListener('input', () => {
          const q = searchInput.value.trim().toLowerCase();
          const rows = listEl.querySelectorAll('.ag-minimap-row');
          rows.forEach(r => {
            const txt = (r.getAttribute('data-search-text') || '').toLowerCase();
            r.style.display = (!q || txt.includes(q)) ? 'flex' : 'none';
          });
        });
      }

      // 3. 浏览器端毫秒级路由监听：一旦切换到其他会话，立刻隐匿旧会话内容，杜绝跨会话残留
      if (!window.__agRouteWatcher) {
        window.__agRouteWatcher = setInterval(() => {
          const curPath = window.location.pathname;
          const curConv = (curPath.split('/c/')[1] || '').split('?')[0] || null;
          const r = document.getElementById('ag-minimap-root');
          if (r) {
            if (!curConv || r.dataset.convId !== curConv) {
              r.style.display = 'none';
            } else {
              r.style.display = '';
            }
          }
        }, 150);
      }

      function getChatScroller() {
        const anchor = document.querySelector('[data-turn-content]') ||
                       document.querySelector('.md-sticky-message-bleed') ||
                       document.querySelector('[data-testid="turn-cards-container"]');
        if (anchor) {
          let curr = anchor;
          while (curr && curr !== document.body) {
            if (curr.scrollHeight > curr.clientHeight && curr.clientHeight > 350) {
              return curr;
            }
            curr = curr.parentElement;
          }
        }
        const candidates = Array.from(document.querySelectorAll('div'));
        return candidates.find(el => {
          if (el.scrollHeight <= el.clientHeight || el.clientHeight < 350) return false;
          if (el.getAttribute('contenteditable') === 'true' || el.classList.contains('cursor-text')) return false;
          return el.getBoundingClientRect().left > 150;
        });
      }

      function pulseHighlight(node) {
        if (!node) return;
        const origBg = node.style.backgroundColor;
        const origTrans = node.style.transition;
        const origRadius = node.style.borderRadius;
        const origOutline = node.style.outline;
        const origBoxShadow = node.style.boxShadow;

        node.style.transition = 'all 0.3s ease';
        node.style.backgroundColor = 'rgba(74, 222, 128, 0.22)';
        node.style.outline = '2px solid rgba(74, 222, 128, 0.7)';
        node.style.boxShadow = '0 0 20px rgba(74, 222, 128, 0.35)';
        node.style.borderRadius = '12px';

        setTimeout(() => {
          node.style.transition = 'all 0.8s ease';
          node.style.backgroundColor = origBg;
          node.style.outline = origOutline;
          node.style.boxShadow = origBoxShadow;
          node.style.borderRadius = origRadius;
          setTimeout(() => {
            node.style.transition = origTrans;
          }, 800);
        }, 2800);
      }

      // 精准平稳居中：绝不失控跳动
      function lockAndCenter(node) {
        if (!node) return;
        window.__minimapIsJumping = true;

        if (window.__minimapAnchorTimer) {
          clearTimeout(window.__minimapAnchorTimer);
        }

        node.scrollIntoView({ behavior: 'auto', block: 'center' });
        pulseHighlight(node);

        window.__minimapAnchorTimer = setTimeout(() => {
          window.__minimapIsJumping = false;
          window.__minimapAnchorTimer = null;
        }, 300);
      }

      // 文本实质性规范化清洗
      function cleanSubstance(text) {
        if (!text) return '';
        return text
          .replace(/@\\[.*?\\]/g, ' ')
          .replace(/<[^>]+>/g, ' ')
          .replace(/\\[([^\\]]+)\\]\\([^)]+\\)/g, '$1')
          .replace(/https?:\\/\\/\\S+/g, ' ')
          .replace(/[\\r\\n\\t]+/g, ' ')
          .replace(/[#*\\x60~_>\\-+=\\[\\]()|:：,，.。!！?？"“”'‘’\\\\/]/g, ' ')
          .replace(/\\s+/g, ' ')
          .trim()
          .toLowerCase();
      }

      // 高鲁棒性模糊语义匹配器（解决引用前缀、时间戳干扰与部分截断）
      function stepMatches(stepNode, itemText) {
        if (!stepNode || !itemText) return false;
        const sNorm = cleanSubstance(stepNode.innerText);
        const pNorm = cleanSubstance(itemText);
        if (!sNorm || !pNorm) return false;

        // 1. 完全包含或头尾包含
        if (pNorm.length >= 6 && sNorm.includes(pNorm.slice(0, 30))) return true;
        if (pNorm.length >= 6 && sNorm.includes(pNorm.slice(-25))) return true;

        // 2. 8 字符滑动窗口切片（精准抵抗中间折叠）
        if (pNorm.length >= 8) {
          const maxCheck = Math.min(pNorm.length, 60);
          for (let offset = 0; offset + 8 <= maxCheck; offset += 6) {
            const chunk = pNorm.slice(offset, offset + 8);
            if (chunk.length >= 6 && sNorm.includes(chunk)) {
              return true;
            }
          }
        }

        // 3. 关键词组合命中
        const words = pNorm.match(/[\\u4e00-\\u9fa5]{2,6}|[a-z0-9_\\-]{3,12}/g) || [];
        const stopWords = new Set(['这个', '那个', '什么', '怎么', '为什么', '可以', '一下', '还是', '不是', '然后', '就是']);
        const validWords = words.filter(w => !stopWords.has(w));
        if (validWords.length === 0) return false;

        let hits = 0;
        const testCount = Math.min(6, validWords.length);
        for (let i = 0; i < testCount; i++) {
          if (sNorm.includes(validWords[i])) hits++;
        }
        return hits >= Math.min(2, testCount) && hits > 0;
      }

      function getLoadOlderButton() {
        const btn = document.querySelector('button[aria-label*="older messages"], button[aria-label*="Load older"]');
        if (!btn) return null;
        if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') return null;
        const label = btn.getAttribute('aria-label') || '';
        if (label.startsWith('No more') || label.includes('No more')) return null;
        const text = (btn.innerText || '').trim();
        if (text.startsWith('No more') || text.includes('No more')) return null;
        return btn;
      }

      function findTarget(targetIdx) {
        const item = promptsData[targetIdx];
        if (!item) return null;
        const steps = Array.from(document.querySelectorAll('[data-testid="user-input-step"]'));
        if (!steps.length) return null;

        // 倒序匹配以优先命中最近的实例
        for (let i = steps.length - 1; i >= 0; i--) {
          if (stepMatches(steps[i], item.text)) {
            return steps[i];
          }
        }

        // 明确点第 1 轮且顶部完全加载完毕
        if (targetIdx === 0 && !getLoadOlderButton() && steps.length > 0) {
          return steps[0];
        }

        // 最后一轮
        if (targetIdx === promptsData.length - 1 && steps.length > 0) {
          return steps[steps.length - 1];
        }

        return null;
      }

      promptsData.forEach((item, idx) => {
        const isBranchTurn = currentForkInfo && idx >= currentForkInfo.forkRound;

        // 若当前为分支会话且达到分叉起点，插入分支隔离分界线
        if (currentForkInfo && idx === currentForkInfo.forkRound) {
          const divider = document.createElement('div');
          divider.className = 'ag-minimap-branch-divider';
          divider.innerHTML = '<span class="ag-minimap-branch-divider-line"></span><span class="ag-minimap-branch-divider-tag">🌿 以下为分支独立探索 (#' + (currentForkInfo.forkRound + 1) + ' 起)</span><span class="ag-minimap-branch-divider-line"></span>';
          listEl.appendChild(divider);
        }

        const row = document.createElement('div');
        row.className = 'ag-minimap-row' + (isBranchTurn ? ' is-branch' : '');
        row.setAttribute('data-idx', idx);
        row.setAttribute('data-search-text', '#' + (idx + 1) + ' ' + (item.text || ''));
        row.title = item.text;

        const idxSpan = document.createElement('span');
        idxSpan.className = 'ag-minimap-row-idx';
        idxSpan.textContent = '#' + (idx + 1);

        const textSpan = document.createElement('span');
        textSpan.className = 'ag-minimap-row-text';
        textSpan.textContent = item.text;

        row.appendChild(idxSpan);
        row.appendChild(textSpan);

        // 创建专属的【Gemini 网页版同款分叉按钮】
        const forkBtn = document.createElement('button');
        forkBtn.className = 'ag-minimap-row-fork';
        forkBtn.title = '创建新的分支对话 (从第 ' + (idx + 1) + ' 轮分叉)';
        forkBtn.innerHTML = ${JSON.stringify(FORK_SVG)};
        forkBtn.onclick = async (e) => {
          e.stopPropagation();

          try {
            window.localStorage.setItem('ag_pending_fork', JSON.stringify({
              fromConvId: currentConvId,
              fromRound: idx + 1,
              fromPrompt: item.text.slice(0, 40),
              time: Date.now()
            }));
          } catch(err) {}

          await jump(e);
          setTimeout(() => {
            let b = null;
            const targetNode = findTarget(idx);
            if (targetNode) {
              let sibling = targetNode.nextElementSibling;
              while (sibling && !b) {
                b = sibling.querySelector?.('[aria-label="Fork Conversation"]');
                if (b) break;
                sibling = sibling.nextElementSibling;
              }
            }
            if (!b) {
              const forkBtns = Array.from(document.querySelectorAll('[aria-label="Fork Conversation"]'));
              b = forkBtns[idx] || forkBtns[forkBtns.length - 1] || document.querySelector('[aria-label="Fork Conversation"]');
            }
            if (b) {
              b.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
              b.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
            }
          }, 250);
        };
        row.appendChild(forkBtn);

        function highlight() {
          document.querySelectorAll('.ag-minimap-row').forEach(r => r.classList.remove('active'));
          row.classList.add('active');
        }
        row.addEventListener('mouseenter', highlight);

        async function jump(e) {
          e.stopPropagation();
          const currentJumpId = Date.now();
          window.__minimapJumpId = currentJumpId;
          window.__minimapIsJumping = true;

          const scroller = getChatScroller();
          if (!scroller) {
            window.__minimapIsJumping = false;
            return;
          }

          const total = promptsData.length;

          // 视觉状态：显示当前正在定位的目标行
          document.querySelectorAll('.ag-minimap-row').forEach(r => r.classList.remove('loading'));
          row.classList.add('loading');

          try {
            // Case 1: 最后一轮提问直接滑到底部
            if (idx === total - 1) {
              scroller.scrollTop = scroller.scrollHeight;
              await new Promise(r => setTimeout(r, 60));
              const steps = Array.from(document.querySelectorAll('[data-testid="user-input-step"]'));
              if (steps.length > 0) {
                lockAndCenter(steps[steps.length - 1]);
              }
              return;
            }

            // Case 2: 目标已经在当前 DOM 中，直接居中定位（0 延迟！）
            let targetNode = findTarget(idx);
            if (targetNode) {
              lockAndCenter(targetNode);
              return;
            }

            // Case 3: 目标在未渲染的上方历史中，需要拉取更早消息
            // 严禁失控狂拉：受控加载，且每次加载保持滚动锚定，绝不机械滚顶！
            const maxRounds = idx === 0 ? 50 : 25;

            for (let round = 0; round < maxRounds; round++) {
              if (window.__minimapJumpId !== currentJumpId) return;

              const btn = getLoadOlderButton();
              if (!btn) break;

              const oldLabel = btn.getAttribute('aria-label');
              const prevScrollHeight = scroller.scrollHeight;
              const prevScrollTop = scroller.scrollTop;

              // 派发点击加载更早批次
              btn.click();

              // 极速等待 DOM 变更
              let changed = false;
              for (let w = 0; w < 16; w++) {
                await new Promise(res => setTimeout(res, 12));
                if (window.__minimapJumpId !== currentJumpId) return;
                const curBtn = getLoadOlderButton();
                if (!curBtn || curBtn.getAttribute('aria-label') !== oldLabel) {
                  changed = true;
                  break;
                }
              }
              if (!changed) break;

              // 【核心防划顶机制：保持滚动锚定】
              // 新消息是插在顶部的，scrollHeight 会增加；
              // 必须补偿 scrollTop 差值，防止视口被机械拖拽到最上方！
              // 仅当用户明确点击的是第 1 轮提问时，才允许向顶部靠拢
              if (idx !== 0) {
                const deltaHeight = scroller.scrollHeight - prevScrollHeight;
                if (deltaHeight > 0) {
                  scroller.scrollTop = prevScrollTop + deltaHeight;
                }
              }

              // 每次加载完成后立即检查目标是否已渲染出现
              targetNode = findTarget(idx);
              if (targetNode) {
                lockAndCenter(targetNode);
                return;
              }
            }

            // 若依然未找到严格匹配节点，尝试邻近查找最近已加载的提问，绝不跳到顶部！
            if (window.__minimapJumpId !== currentJumpId) return;
            targetNode = findTarget(idx);
            if (targetNode) {
              lockAndCenter(targetNode);
            } else if (idx === 0 && !getLoadOlderButton()) {
              const steps = Array.from(document.querySelectorAll('[data-testid="user-input-step"]'));
              if (steps.length > 0) lockAndCenter(steps[0]);
            } else {
              // 找不到时在邻近范围内寻找最接近的目标节点
              for (let offset = 1; offset <= 5; offset++) {
                if (idx + offset < total) {
                  const near = findTarget(idx + offset);
                  if (near) { lockAndCenter(near); return; }
                }
                if (idx - offset >= 0) {
                  const near = findTarget(idx - offset);
                  if (near) { lockAndCenter(near); return; }
                }
              }
            }
          } finally {
            if (window.__minimapJumpId === currentJumpId) {
              row.classList.remove('loading');
              setTimeout(() => {
                window.__minimapIsJumping = false;
              }, 300);
            }
          }
        }

        row.onclick = jump;
        listEl.appendChild(row);
      });

      if (listEl.lastElementChild) listEl.lastElementChild.classList.add('active');

      // 用户滚动监听联动高亮（严格基于语义匹配当前顶端步骤，杜绝 DOM 子集索引错位）
      const scroller = getChatScroller();
      if (scroller && !scroller.__minimapScrollBound) {
        scroller.__minimapScrollBound = true;
        let lastScrollCheck = 0;
        let ticking = false;

        scroller.addEventListener('scroll', () => {
          if (window.__minimapIsJumping) return;

          const now = Date.now();
          if (now - lastScrollCheck < 100) return;
          lastScrollCheck = now;

          if (ticking) return;
          ticking = true;
          requestAnimationFrame(() => {
            ticking = false;
            const rootEl = document.getElementById('ag-minimap-root');
            if (rootEl && rootEl.matches(':hover')) return;

            const steps = Array.from(document.querySelectorAll('[data-testid="user-input-step"]'));
            if (!steps.length) return;
            const scrollerRect = scroller.getBoundingClientRect();
            let activeStep = null;
            for (let i = 0; i < steps.length; i++) {
              const rect = steps[i].getBoundingClientRect();
              if (rect.top <= scrollerRect.top + 220) {
                activeStep = steps[i];
              }
            }
            if (!activeStep) activeStep = steps[0];

            let matchedPromptIdx = -1;
            for (let p = promptsData.length - 1; p >= 0; p--) {
              if (stepMatches(activeStep, promptsData[p].text)) {
                matchedPromptIdx = p;
                break;
              }
            }

            if (matchedPromptIdx !== -1) {
              document.querySelectorAll('.ag-minimap-row').forEach((r, i) => {
                r.classList.toggle('active', i === matchedPromptIdx);
              });
            }
          });
        }, { passive: true });
      }

      // 对标 Gemini 网页版：增强并本地化所有原生消息工具栏的分叉按钮文案与菜单
      const enhanceNativeForkButtons = () => {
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
      };
      enhanceNativeForkButtons();

      if (!window.__forkObserverActive) {
        window.__forkObserverActive = true;
        const observer = new MutationObserver(() => {
          enhanceNativeForkButtons();
          document.querySelectorAll('[data-testid="fork-target-option"]').forEach(el => {
            if (el.innerText.includes('current workspace') && !el.dataset.localized) {
              el.dataset.localized = 'true';
              el.innerHTML = '<span style="font-weight:600;display:block">在当前工作区创建分支</span><span style="font-size:11px;opacity:0.75;display:block;margin-top:2px">继承当前点全部历史并在本项目继续</span>';
            } else if (el.innerText.includes('shared workspace') && !el.dataset.localized) {
              el.dataset.localized = 'true';
              el.innerHTML = '<span style="font-weight:600;display:block">在独立工作区创建分支</span><span style="font-size:11px;opacity:0.75;display:block;margin-top:2px">在共享/隔离工作区中独立探索</span>';
            }
          });
        });
        observer.observe(document.body, { childList: true, subtree: true });
      }

    })()
  `;

  const evalRes = await sendCDP('Runtime.evaluate', { expression: code, returnByValue: true });
  if (evalRes && evalRes.exceptionDetails) {
    log(`Render error for conv ${convId}:`, JSON.stringify(evalRes.exceptionDetails));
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
