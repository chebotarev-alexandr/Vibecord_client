const os = require('os');
const { app, BrowserWindow, ipcMain, desktopCapturer, session, protocol, net, powerSaveBlocker } = require('electron');
const path = require('path');
const { pathToFileURL } = require('url');

let win = null;
let pendingScreenSource = null;

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'app',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

function registerAppProtocol() {
  protocol.handle('app', (request) => {
    try {
      const url = new URL(request.url);
      let rel = decodeURIComponent(url.pathname);
      if (!rel || rel === '/') rel = '/index.html';
      const filePath = path.normalize(path.join(__dirname, 'renderer', rel));
      // prevent traversal outside renderer/
      const base = path.normalize(path.join(__dirname, 'renderer'));
      if (!filePath.startsWith(base)) {
        return new Response('forbidden', { status: 403 });
      }
      return net.fetch(pathToFileURL(filePath).toString()).catch(() => new Response('not found', { status: 404 }));
    } catch (e) {
      return new Response('not found', { status: 404 });
    }
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1000,
    minHeight: 640,
    backgroundColor: '#1e1f22',
    title: 'Vibecord',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
    },
  });
  win.loadURL('app://bundle/index.html');

  // F12 / Ctrl+Shift+I — DevTools (для диагностики)
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const key = String(input.key || '').toLowerCase();
    if (key === 'f12' || (input.control && input.shift && key === 'i')) {
      win.webContents.toggleDevTools();
      event.preventDefault();
    }
  });
  win.on('closed', () => { win = null; });

  if (process.env.DL_DEBUG) {
    win.webContents.on('did-finish-load', () => {
      console.log('[debug] did-finish-load:', win.webContents.getURL());
    });
    win.webContents.on('did-fail-load', (...args) => {
      console.log('[debug] did-fail-load:', args.join(' '));
    });
    win.webContents.on('console-message', (...args) => {
      console.log('[renderer]', ...args.slice(1));
    });
    win.webContents.on('render-process-gone', (e, details) => {
      console.log('[debug] render-process-gone:', JSON.stringify(details));
    });
    win.webContents.openDevTools({ mode: 'detach' });
  }
}

/* ---------------- автообновление (GitHub Releases репозитория клиента) ---------------- */

let updaterState = { state: 'idle' };

function pushUpdaterState(s) {
  updaterState = s;
  try {
    if (win && !win.isDestroyed()) win.webContents.send('updater:state', s);
  } catch (e) {}
}

let updaterRef = null;

function setupUpdater() {
  ipcMain.handle('updater:state', () => updaterState);
  ipcMain.handle('updater:check', async () => {
    if (!updaterRef) return updaterState;
    try {
      await updaterRef.checkForUpdates();
      return updaterState;
    } catch (e) {
      return { state: 'error', message: String((e && e.message) || e) };
    }
  });
  ipcMain.handle('updater:install', () => {
    try {
      if (updaterRef) updaterRef.quitAndInstall();
    } catch (e) {}
    return true;
  });

  if (!app.isPackaged) return; // в dev-режиме обновления не проверяем
  let autoUpdater;
  try {
    autoUpdater = require('electron-updater').autoUpdater;
  } catch (e) {
    pushUpdaterState({ state: 'unsupported', message: 'electron-updater недоступен' });
    return;
  }
  updaterRef = autoUpdater;
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on('checking-for-update', () => pushUpdaterState({ state: 'checking' }));
  autoUpdater.on('update-available', (info) => pushUpdaterState({ state: 'available', version: info.version }));
  autoUpdater.on('update-not-available', () => pushUpdaterState({ state: 'idle' }));
  autoUpdater.on('download-progress', (p) =>
    pushUpdaterState({ state: 'downloading', percent: Math.round(p.percent || 0) }));
  autoUpdater.on('update-downloaded', (info) => pushUpdaterState({ state: 'downloaded', version: info.version }));
  autoUpdater.on('error', (err) => {
    const message = String((err && err.message) || err);
    // на неподписанном macOS автообновление невозможно — не пугаем пользователя
    if (process.platform === 'darwin') pushUpdaterState({ state: 'unsupported', message });
    else pushUpdaterState({ state: 'error', message });
  });

  const check = () => autoUpdater.checkForUpdates().catch(() => {});
  setTimeout(check, 4000);
  setInterval(check, 30 * 60 * 1000);
}

// Стрим экрана — кор-фича: не даём Chromium душить рендерер в фоне и когда окно перекрыто.
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

app.whenReady().then(() => {
  registerAppProtocol();

  // Allow media permissions (mic / camera / display capture) for our local UI.
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
    const allowed = new Set([
      'media',
      'display-capture',
      'clipboard-read',
      'clipboard-sanitized-write',
      'fullscreen',
      'notifications',
      'speaker-selection',
    ]);
    callback(allowed.has(permission));
  });
  session.defaultSession.setPermissionCheckHandler((webContents, permission) => {
    const allowed = new Set([
      'media',
      'display-capture',
      'clipboard-read',
      'clipboard-sanitized-write',
      'fullscreen',
      'notifications',
    ]);
    return allowed.has(permission);
  });

  // getDisplayMedia handler: return the source chosen by the in-app picker.
  session.defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
    try {
      let sources = [];
      for (const types of [['screen'], ['window']]) {
        try {
          const list = await desktopCapturer.getSources({ types });
          sources = sources.concat(list);
        } catch (e) {}
      }
      let src = pendingScreenSource ? sources.find((s) => s.id === pendingScreenSource) : null;
      if (!src) src = sources.find((s) => s.id.startsWith('screen:')) || sources[0];
      pendingScreenSource = null;
      if (src) {
        const payload = { video: src };
        // Системный звук (loopback) поддерживается Electron на Windows.
        if (process.platform === 'win32') payload.audio = 'loopback';
        try {
          callback(payload);
        } catch (e) {
          callback({ video: src });
        }
      } else callback({});
    } catch (e) {
      callback({});
    }
  });

  ipcMain.handle('screen:getSources', async () => {
    const sources = [];
    const wanted = [
      { types: ['screen'], thumbnailSize: { width: 360, height: 203 } },
      { types: ['window'], thumbnailSize: { width: 360, height: 203 }, fetchWindowIcons: true },
    ];
    for (const opts of wanted) {
      try {
        const list = await desktopCapturer.getSources(opts);
        for (const s of list) {
          sources.push({
            id: s.id,
            name: s.name,
            thumbnail: s.thumbnail ? s.thumbnail.toDataURL() : '',
            displayId: s.display_id,
          });
        }
      } catch (e) {
        // На некоторых системах (Wayland/без WM) один из типов может падать — не рушим весь список.
      }
    }
    return sources;
  });

  ipcMain.handle('screen:setSource', (event, id) => {
    pendingScreenSource = id || null;
    return true;
  });

  // Boost priority + prevent display sleep while streaming.
  let streamBlocker = null;
  const childPids = () => {
    const pids = new Set([process.pid]);
    try { for (const m of app.getAppMetrics()) pids.add(m.pid); } catch {}
    return [...pids];
  };
  ipcMain.handle('app:streaming', (_ev, on) => {
    try {
      if (on) {
        if (!streamBlocker) streamBlocker = powerSaveBlocker.start('prevent-display-sleep');
        for (const pid of childPids()) {
          try { os.setPriority(pid, os.constants.priority.PRIORITY_HIGH_PRIORITY); } catch {}
        }
      } else {
        if (streamBlocker) { try { powerSaveBlocker.stop(streamBlocker); } catch {} streamBlocker = null; }
        for (const pid of childPids()) {
          try { os.setPriority(pid, os.constants.priority.PRIORITY_NORMAL); } catch {}
        }
      }
    } catch (e) { /* привилегии могут не позволить понизить nice — не критично */ }
    return true;
  });

  ipcMain.handle('app:platform', () => process.platform);
  ipcMain.handle('app:version', () => app.getVersion());

  createWindow();
  setupUpdater();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
