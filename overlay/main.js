/* SoundCloud Lyrics Sync — внешний оверлей (Electron)
 * Прозрачное окно поверх всех приложений. По умолчанию — click-through,
 * чтобы не мешать игре (камера по краям экрана в Dota 2 работает).
 */

const {
  app,
  BrowserWindow,
  ipcMain,
  Tray,
  Menu,
  globalShortcut,
  screen,
  nativeImage,
  dialog,
} = require('electron');

const path = require('path');
const fs = require('fs');
const http = require('http');

const DEFAULT_CONFIG = {
  x: null,
  y: null,
  width: 460,
  height: 620,
  backgroundOpacity: 0.35,
  fontSize: 20,
  clickThrough: true,
  offsetByTrack: {},
};

const FALLBACK_ICON =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAADQSURBVDhPY6Ap+B/EoPE/mMHhfyiDAVSIMPgfz8DxL4ShHYi/AzX+R8b/QhmWA2kJqFJMAJQ0ACq6jqwJHQMNfg5yFVQLAkBtvo9NEzoGWvIeSKO6BKh5OrpCfBiofjtUK9x2DD8TxOEMChADgH7HkCQGhzEEgA0A+ikDqwLCuAFsADSusSkghBMgBvgzCGCRJAYjEhjQG/uxKMCJQVEO1QoBoGRLUkxgS0xAAyKIMQSopgCqBRNAXXIch0bsyRgb+BfGYAGN3gaQjdg1MjAAAKBzfS28Kuc3AAAAAElFTkSuQmCC';

let win = null;
let tray = null;
let server = null;

let config = { ...DEFAULT_CONFIG };
let configPath = '';
let editMode = false;
let isQuitting = false;
let autoLockTimer = null;
let boundsTimer = null;

let lastState = null;
let lastLyrics = null;

/* Очередь фидбека из оверлея: расширение забирает её через GET /feedback. */
const feedbackQueue = [];
let feedbackSeq = 0;
const FEEDBACK_TTL = 20000;

function pushFeedback(payload) {
  if (!payload || typeof payload !== 'object') return;

  feedbackQueue.push({
    id: ++feedbackSeq,
    type: payload.type === 'url' ? 'url' : 'verdict',
    verdict: payload.verdict === 'bad' ? 'bad' : payload.verdict === 'good' ? 'good' : '',
    url: String(payload.url || ''),
    trackKey: String(payload.trackKey || ''),
    at: Date.now(),
  });

  if (feedbackQueue.length > 20) feedbackQueue.splice(0, feedbackQueue.length - 20);
}

function pruneFeedback() {
  const now = Date.now();

  for (let i = feedbackQueue.length - 1; i >= 0; i -= 1) {
    if (now - feedbackQueue[i].at > FEEDBACK_TTL) feedbackQueue.splice(i, 1);
  }
}

const gotLock = app.requestSingleInstanceLock();

if (!gotLock) {
  app.quit();
} else {
  app.setName('SoundCloud Lyrics Overlay');

  app.on('second-instance', () => {
    if (win && !win.isDestroyed()) {
      win.showInactive();
      if (!config.clickThrough) win.focus();
    }
  });

  app.whenReady().then(start);

  app.on('window-all-closed', () => {
    /* остаёмся в трее */
  });

  app.on('will-quit', () => {
    isQuitting = true;
    globalShortcut.unregisterAll();
    if (server) {
      try {
        server.close();
      } catch (err) {
        /* ignore */
      }
    }
    persist();
  });
}

function start() {
  configPath = path.join(app.getPath('userData'), 'sc-lyrics-overlay.json');
  config = loadConfig();

  createWindow();
  createTray();
  startServer();
  registerShortcuts();

  console.log('[overlay] started, config:', configPath);
}

/* ------------------------------ конфиг ------------------------------ */

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function loadConfig() {
  let parsed = {};

  try {
    parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (err) {
    parsed = {};
  }

  const merged = { ...DEFAULT_CONFIG, ...(parsed && typeof parsed === 'object' ? parsed : {}) };

  merged.width = clamp(Number(merged.width) || 460, 280, 1400);
  merged.height = clamp(Number(merged.height) || 620, 180, 1600);
  merged.backgroundOpacity = clamp(Number(merged.backgroundOpacity) || 0.35, 0.05, 0.95);
  merged.fontSize = clamp(Number(merged.fontSize) || 20, 12, 48);
  merged.clickThrough = merged.clickThrough !== false;
  merged.offsetByTrack =
    merged.offsetByTrack && typeof merged.offsetByTrack === 'object' ? merged.offsetByTrack : {};

  return merged;
}

function persist() {
  try {
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
  } catch (err) {
    console.error('[overlay] save config:', err.message);
  }
}

function publicConfig() {
  return {
    backgroundOpacity: config.backgroundOpacity,
    fontSize: config.fontSize,
    clickThrough: config.clickThrough,
    editMode,
    offsetByTrack: config.offsetByTrack,
  };
}

/* ------------------------------ окно ------------------------------ */

function createWindow() {
  const area = screen.getPrimaryDisplay().workArea;
  const width = config.width;
  const height = config.height;
  const x = config.x == null ? Math.round(area.x + area.width - width - 40) : config.x;
  const y = config.y == null ? Math.round(area.y + area.height * 0.12) : config.y;

  win = new BrowserWindow({
    width,
    height,
    x,
    y,
    minWidth: 280,
    minHeight: 160,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: true,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: true,
    show: false,
    focusable: true,
    roundedCorners: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
      spellcheck: false,
    },
  });

  win.setAlwaysOnTop(true, 'screen-saver');

  if (typeof win.setVisibleOnAllWorkspaces === 'function') {
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  }

  win.loadFile(path.join(__dirname, 'overlay.html'));

  win.webContents.on('did-fail-load', (event, code, description, url) => {
    console.error('[overlay] did-fail-load:', code, description, url);
  });

  win.webContents.on('preload-error', (event, preloadPath, error) => {
    console.error('[overlay] preload-error:', preloadPath, error && error.message);
  });

  win.webContents.on('render-process-gone', (event, details) => {
    console.error('[overlay] render-process-gone:', details && details.reason);
  });

  win.webContents.on('console-message', (...args) => {
    const detail = args[1];

    if (detail && typeof detail === 'object') {
      if (detail.level === 'error') console.error('[renderer]', detail.message);
      return;
    }

    if (typeof detail === 'number' && detail >= 2) {
      console.error('[renderer]', args[2]);
    }
  });

  win.once('ready-to-show', () => {
    win.showInactive();
    applyEditMode(false, { silent: true });
    sendToRenderer('config', publicConfig());
  });

  win.webContents.on('did-finish-load', () => {
    sendToRenderer('config', publicConfig());
    sendToRenderer('edit-mode', editMode);
    if (lastState) sendToRenderer('playback-state', lastState);
    if (lastLyrics) sendToRenderer('lyrics', lastLyrics);
  });

  win.on('moved', saveBoundsSoon);
  win.on('resized', saveBoundsSoon);

  win.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      win.hide();
    }
  });

  win.on('closed', () => {
    win = null;
  });
}

function saveBoundsSoon() {
  clearTimeout(boundsTimer);
  boundsTimer = setTimeout(() => {
    if (!win || win.isDestroyed()) return;
    const bounds = win.getBounds();
    config.x = bounds.x;
    config.y = bounds.y;
    config.width = bounds.width;
    config.height = bounds.height;
    persist();
  }, 250);
}

function sendToRenderer(channel, payload) {
  if (!win || win.isDestroyed()) return;

  try {
    win.webContents.send(channel, payload);
  } catch (err) {
    /* renderer is not ready or already gone */
  }
}

/* --------------------------- режим оверлея --------------------------- */

function applyEditMode(enabled, opts) {
  editMode = !!enabled;
  config.clickThrough = !editMode;

  if (win && !win.isDestroyed()) {
    if (editMode) {
      win.setIgnoreMouseEvents(false);
      win.setFocusable(true);
      win.showInactive();
      win.focus();
      resetAutoLock();
    } else {
      win.blur();
      win.setIgnoreMouseEvents(true, { forward: true });
      win.setFocusable(false);
      clearTimeout(autoLockTimer);
      autoLockTimer = null;
    }

    if (!opts || !opts.silent) {
      sendToRenderer('edit-mode', editMode);
      sendToRenderer('config', publicConfig());
    }
  }

  persist();
  updateTray();
}

function resetAutoLock() {
  clearTimeout(autoLockTimer);

  if (!editMode) return;

  autoLockTimer = setTimeout(() => {
    applyEditMode(false);
  }, 20000);
}

function toggleVisible() {
  if (!win || win.isDestroyed()) {
    createWindow();
    return;
  }

  if (win.isVisible()) {
    win.hide();
  } else {
    win.showInactive();
    if (!config.clickThrough) win.focus();
  }
}

function resetPosition() {
  if (!win || win.isDestroyed()) return;

  const area = screen.getPrimaryDisplay().workArea;
  const bounds = win.getBounds();
  win.setPosition(
    Math.round(area.x + area.width - bounds.width - 40),
    Math.round(area.y + area.height * 0.12)
  );
  saveBoundsSoon();
}

function quitApp() {
  isQuitting = true;
  app.quit();
}

/* ------------------------------- трей ------------------------------- */

function createTray() {
  let image = nativeImage.createFromPath(path.join(__dirname, 'tray.png'));

  if (image.isEmpty()) {
    image = nativeImage.createFromDataURL(FALLBACK_ICON);
  }

  tray = new Tray(image);
  tray.setToolTip('SoundCloud Lyrics Overlay');
  tray.on('click', toggleVisible);

  updateTray();
}

function updateTray() {
  if (!tray) return;

  const opacityItems = [20, 30, 40, 50, 60, 70, 80].map((percent) => ({
    label: percent + '%',
    type: 'radio',
    checked: Math.round(config.backgroundOpacity * 100) === percent,
    click: () => setBackgroundOpacity(percent / 100),
  }));

  const menu = Menu.buildFromTemplate([
    {
      label: editMode ? 'Выйти из режима редактирования' : 'Режим редактирования',
      type: 'checkbox',
      checked: editMode,
      click: () => applyEditMode(!editMode),
    },
    {
      label: 'Показать / скрыть',
      click: toggleVisible,
    },
    { type: 'separator' },
    {
      label: 'Прозрачность фона',
      submenu: opacityItems,
    },
    { type: 'separator' },
    {
      label: 'Сбросить позицию',
      click: resetPosition,
    },
    {
      label: 'Выход',
      click: quitApp,
    },
  ]);

  tray.setContextMenu(menu);
}

function setBackgroundOpacity(value) {
  config.backgroundOpacity = clamp(value, 0.05, 0.95);
  sendToRenderer('config', publicConfig());
  persist();
  updateTray();
}

/* ------------------------------ сервер ------------------------------ */

function startServer() {
  server = http.createServer((req, res) => {
    setCors(res);

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === 'GET' && (req.url === '/health' || req.url === '/')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          app: 'sc-lyrics-overlay',
          alwaysOnTop: win && !win.isDestroyed() ? win.isAlwaysOnTop() : false,
          visible: win && !win.isDestroyed() ? win.isVisible() : false,
          focusable: win && !win.isDestroyed() ? win.isFocusable() : false,
          clickThrough: !!config.clickThrough,
          editMode,
        })
      );
      return;
    }

    if (req.method === 'POST' && req.url === '/state') {
      readBody(req, (body) => {
        try {
          handleState(JSON.parse(body));
        } catch (err) {
          /* ignore bad payload */
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
      });
      return;
    }

    if (req.method === 'POST' && req.url === '/lyrics') {
      readBody(req, (body) => {
        try {
          handleLyrics(JSON.parse(body));
        } catch (err) {
          /* ignore bad payload */
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
      });
      return;
    }

    if (req.method === 'GET' && req.url.split('?')[0] === '/feedback') {
      pruneFeedback();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, commands: feedbackQueue }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  });

  server.on('error', (err) => {
    console.error('[overlay] server error:', err.message);

    if (err.code === 'EADDRINUSE') {
      dialog.showErrorBox(
        'SoundCloud Lyrics Overlay',
        'Порт 17873 уже занят. Закрой другой экземпляр оверлея и запусти снова.'
      );
    }
  });

  server.listen(17873, '127.0.0.1', () => {
    console.log('[overlay] listening on http://127.0.0.1:17873');
  });
}

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  res.setHeader('Access-Control-Max-Age', '86400');
}

function readBody(req, callback) {
  let body = '';
  let tooBig = false;

  req.on('data', (chunk) => {
    if (tooBig) return;
    body += chunk;
    if (body.length > 300000) {
      tooBig = true;
      req.destroy();
    }
  });

  req.on('end', () => {
    if (!tooBig) callback(body);
  });
}

function handleState(raw) {
  if (!raw || typeof raw !== 'object') return;

  lastState = {
    title: String(raw.title || ''),
    artist: String(raw.artist || ''),
    currentTime: Math.max(0, Number(raw.currentTime) || 0),
    duration: Math.max(0, Number(raw.duration) || 0),
    paused: !!raw.paused,
    url: String(raw.url || ''),
    updatedAt: Date.now(),
  };

  sendToRenderer('playback-state', lastState);
}

function handleLyrics(raw) {
  if (!raw || typeof raw !== 'object') return;

  lastLyrics = {
    loading: !!raw.loading,
    lines: Array.isArray(raw.lines) ? raw.lines : [],
    synced: !!raw.synced,
    source: String(raw.source || ''),
    geniusUrl: String(raw.geniusUrl || ''),
    trackKey: String(raw.trackKey || ''),
    error: raw.error ? String(raw.error) : '',
  };

  sendToRenderer('lyrics', lastLyrics);
}

/* --------------------------- горячие клавиши --------------------------- */

function registerShortcuts() {
  try {
    globalShortcut.register('Alt+Shift+L', () => applyEditMode(!editMode));
    globalShortcut.register('Alt+Shift+H', toggleVisible);
  } catch (err) {
    console.error('[overlay] shortcuts:', err.message);
  }
}

/* -------------------------------- IPC -------------------------------- */

ipcMain.handle('get-config', () => publicConfig());

ipcMain.handle('set-config', (event, patch) => {
  if (patch && typeof patch === 'object') {
    if (typeof patch.backgroundOpacity === 'number') {
      config.backgroundOpacity = clamp(patch.backgroundOpacity, 0.05, 0.95);
    }
    if (typeof patch.fontSize === 'number') {
      config.fontSize = clamp(patch.fontSize, 12, 48);
    }
    if (patch.offsetByTrack && typeof patch.offsetByTrack === 'object') {
      config.offsetByTrack = patch.offsetByTrack;
    }

    persist();
    updateTray();
  }

  return publicConfig();
});

ipcMain.on('overlay-touch', () => resetAutoLock());
ipcMain.on('overlay-feedback', (event, payload) => pushFeedback(payload));
ipcMain.on('set-edit-mode', (event, enabled) => applyEditMode(!!enabled));
ipcMain.on('quit', quitApp);
ipcMain.on('hide', () => {
  if (win && !win.isDestroyed()) win.hide();
});
