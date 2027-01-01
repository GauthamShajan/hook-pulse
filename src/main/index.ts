import { app, shell, BrowserWindow, ipcMain, nativeTheme } from 'electron';
import { join } from 'path';
import { electronApp, optimizer, is } from '@electron-toolkit/utils';
import icon from '../../resources/icon.png?asset';
import { WorkerManager } from './worker-manager';

// Lets tests, or a second copy of the app, use a separate database
if (process.env['HOOKPULSE_USER_DATA']) {
  app.setPath('userData', process.env['HOOKPULSE_USER_DATA']);
}

const workerManager = new WorkerManager();

function createWindow(): void {
  const mainWindow = new BrowserWindow({
    width: 1200,
    height: 780,
    minWidth: 860,
    minHeight: 520,
    // Same as --ground in main.css, so the window does not flash white while it loads
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0f2029' : '#f1f6f6',
    show: false,
    autoHideMenuBar: true,
    // The installed Windows and macOS apps use the icon from the build folder
    ...(process.platform === 'linux' || !app.isPackaged ? { icon } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      nodeIntegration: false,
      contextIsolation: true,
    },
  });

  mainWindow.on('ready-to-show', () => {
    mainWindow.show();
  });

  mainWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url);
    return { action: 'deny' };
  });

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL']);
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'));
  }
}

app.whenReady().then(() => {
  // Must match appId in electron-builder.yml, so Windows links the window to its shortcut
  electronApp.setAppUserModelId('io.github.gauthamshajan.hookpulse');

  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window);
  });

  // Register real IPC handlers and spawn the UtilityProcess + HTTP sink
  workerManager.registerIpcHandlers();
  workerManager.start();

  ipcMain.on('ping', () => console.log('pong'));

  createWindow();

  app.on('activate', function () {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', async (event) => {
  event.preventDefault();
  await workerManager.stop();
  app.exit(0);
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});