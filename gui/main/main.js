// @ts-check
// Окно LocAI (бывший StrataChat): Electron, главный процесс. Агент — тот же, что в консоли (lib/), через
// ChatService; окно, preload и renderer перенесены из StrataChat без изменений внешнего вида.
import path from 'node:path';
import { BrowserWindow, Menu, app, ipcMain, shell } from 'electron';
import { ChatService } from './chat.js';
import { Store } from './db.js';

const here = import.meta.dirname;

// История чатов — там же, где у StrataChat (~/.config/StrataChat/stratachat.db на Linux): переписка сохраняется
app.setPath('userData', path.join(app.getPath('appData'), 'StrataChat'));

/** @type {?Store} */
let store = null;
/** @type {?ChatService} */
let chat = null;

/**
 * Рассылка событий во все открытые окна
 * @param {string} channel
 * @param {object} payload
 */
function broadcast(channel, payload) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.webContents.isDestroyed()) win.webContents.send(channel, payload);
  }
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1440,
    height: 800,
    minWidth: 400,
    minHeight: 300,
    frame: false,               // без системной рамки и заголовка
    show: false,
    backgroundColor: '#f5f5f5', // цвет фона до отрисовки страницы
    webPreferences: {
      preload: path.join(here, '../preload/preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.once('ready-to-show', () => win.show());

  // Сообщаем окну о смене состояния, чтобы кнопка меняла иконку
  win.on('maximize', () => win.webContents.send('window:maximized-changed', true));
  win.on('unmaximize', () => win.webContents.send('window:maximized-changed', false));

  // Ссылки из ответов открываем во внешнем браузере, а не внутри приложения
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (url !== win.webContents.getURL()) {
      event.preventDefault();
      openExternal(url);
    }
  });

  win.loadFile(path.join(here, '../renderer/index.html'));
}

/** @param {string} url */
function openExternal(url) {
  if (/^https?:\/\//i.test(url)) shell.openExternal(url);
}

/**
 * Окно, из которого пришла команда
 * @param {Electron.IpcMainEvent | Electron.IpcMainInvokeEvent} event
 */
function senderWindow(event) {
  return BrowserWindow.fromWebContents(event.sender);
}

ipcMain.handle('app:get-version', () => app.getVersion());

ipcMain.on('window:minimize', (event) => senderWindow(event)?.minimize());

ipcMain.on('window:toggle-maximize', (event) => {
  const win = senderWindow(event);
  if (!win) return;
  if (win.isMaximized()) win.unmaximize();
  else win.maximize();
});

ipcMain.on('window:close', (event) => senderWindow(event)?.close());

ipcMain.handle('window:is-maximized', (event) => senderWindow(event)?.isMaximized() ?? false);

// ---------- Чат ----------

ipcMain.handle('chat:history', (_event, chatId) => chat?.history(Number(chatId)));
ipcMain.handle('chat:send', (_event, chatId, text) => chat?.send(Number(chatId), text));
ipcMain.on('chat:stop', (_event, chatId) => chat?.stop(Number(chatId)));

app.whenReady().then(() => {
  // База лежит в папке данных приложения (~/.config/<name>/ на Linux)
  store = new Store(path.join(app.getPath('userData'), 'stratachat.db'));
  chat = new ChatService(store, broadcast);

  Menu.setApplicationMenu(null); // убираем верхнее меню
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

// Выход: прервать ответы, сохранить их, остановить песочницы агента — и только потом закрыть БД
let quitting = false;
app.on('will-quit', (event) => {
  if (quitting) return;
  quitting = true;
  event.preventDefault();
  Promise.resolve(chat?.shutdown())
    .catch((err) => console.error('Ошибка при выходе:', err))
    .finally(() => {
      store?.close();
      app.exit(0);
    });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
