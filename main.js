const { app, BrowserWindow, ipcMain, desktopCapturer, session, protocol, net } = require('electron');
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
    title: 'Discord Lite',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  win.loadURL('app://bundle/index.html');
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
      if (src) callback({ video: src });
      else callback({});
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

  ipcMain.handle('app:platform', () => process.platform);

  createWindow();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
