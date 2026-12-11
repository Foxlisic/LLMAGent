// @ts-check
// Окно LocAI (бывший StrataChat): Electron, главный процесс. Агент — тот же, что в консоли (lib/), через
// ChatService; окно, preload и renderer перенесены из StrataChat без изменений внешнего вида.
import fs from 'node:fs';
import path from 'node:path';
import { BrowserWindow, Menu, app, dialog, ipcMain, nativeImage, shell } from 'electron';
import { ROOT } from '../../config.js';
import { ChatService, uiSettings } from './chat.js';
import { createCodec } from './images.js';
import { profileView } from './profiles.js';
import { BASE_SLUG, Profiles } from '../../lib/app/profiles.js';
import { Store } from './db.js';

const here = import.meta.dirname;

// История чатов — в проекте: storage/db/agent-ask.db (в .gitignore)
const DB_FILE = path.join(ROOT, 'storage', 'db', 'agent-ask.db');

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
  // gui_maximized (storage/config.json): окно сразу во весь экран; кнопка в заголовке умеет свернуть обратно
  const maximized = uiSettings().maximized;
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

  win.once('ready-to-show', () => {
    if (maximized) win.maximize();
    win.show();
  });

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
// Настройки окна из storage/config.json (gui_*); config.json с ошибкой — значения по умолчанию, ошибку покажет чат
ipcMain.handle('app:ui-settings', () => uiSettings());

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
// images: [{name, data: Uint8Array}] — main проверяет и пересобирает их сам (images.js)
ipcMain.handle('chat:send', (_event, chatId, text, images) => chat?.send(Number(chatId), text, imageList(images)));
// PNG картинки сообщения (уже пересобранный) — окно показывает его через blob:
ipcMain.handle('chat:image', (_event, id) => chat?.image(Number(id)));
// панель контекста: { map, busySince } — карта контекста чата (null — сеанса ещё нет)
ipcMain.handle('chat:context', (_event, chatId) => chat?.context(Number(chatId)));

/**
 * Картинки из окна: только {name, data: Uint8Array}, остальное отбрасывается
 * @param {unknown} images
 * @returns {{name: string, data: Uint8Array}[]}
 */
function imageList(images) {
  if (!Array.isArray(images)) return [];
  return images.map((img) => {
    if (!img || !(img.data instanceof Uint8Array)) throw new Error('Картинка: ожидаются данные файла');
    return { name: String(img.name ?? ''), data: img.data };
  });
}
ipcMain.on('chat:stop', (_event, chatId) => chat?.stop(Number(chatId)));

// ---------- Список: проекты, папки, чаты (после изменений — событие chats:changed во все окна) ----------

/** @param {unknown} v id или null */
const optId = (v) => (v === null || v === undefined ? null : Number(v));
/** @param {unknown} v */
const kindOf = (v) => {
  if (v === 'project' || v === 'folder' || v === 'chat') return v;
  throw new Error(`Неизвестный вид: ${String(v)}`);
};

ipcMain.handle('chats:tree', () => chat?.tree());
ipcMain.handle('chats:create', (_event, project, folder) => chat?.createChat(optId(project), optId(folder)));
ipcMain.handle('chats:rename', (_event, id, title) => chat?.renameChat(Number(id), title));
ipcMain.handle('chats:archive', (_event, id, archived) => chat?.archiveChat(Number(id), Boolean(archived)));
ipcMain.handle('chats:move', (_event, id, project, folder) => chat?.moveChat(Number(id), optId(project), optId(folder)));
ipcMain.handle('chats:delete', (_event, id) => chat?.deleteChat(Number(id)));
// отладка: история чата, как её видит модель → storage/sessions/<id>.json; показать файл — только оттуда
ipcMain.handle('chats:export', (_event, id) => chat?.exportHistory(Number(id)));
ipcMain.handle('chats:show-export', (_event, file) => {
  const dir = chat?.sessionsDir;
  const full = path.resolve(String(file ?? ''));
  if (dir && full.startsWith(path.resolve(dir) + path.sep) && fs.existsSync(full)) shell.showItemInFolder(full);
});
// Автоматизация: свои агенты (agents/) и их запуски — чаты с агентом
ipcMain.handle('agents:list', () => chat?.agents());
ipcMain.handle('agents:create', (_event, name, root) => chat?.createAgentChat(name, root));
ipcMain.handle('projects:create', (_event, title) => chat?.createProject(title ?? undefined));
ipcMain.handle('projects:rename', (_event, id, title) => chat?.renameProject(Number(id), title));
ipcMain.handle('projects:archive', (_event, id, archived) => chat?.archiveProject(Number(id), Boolean(archived)));
ipcMain.handle('projects:collapse', (_event, id, collapsed) => chat?.collapseProject(Number(id), Boolean(collapsed)));
ipcMain.handle('projects:delete', (_event, id) => chat?.deleteProject(Number(id)));
ipcMain.handle('folders:create', (_event, project, title) => chat?.createFolder(Number(project), title ?? undefined));
ipcMain.handle('folders:rename', (_event, id, title) => chat?.renameFolder(Number(id), title));
ipcMain.handle('folders:archive', (_event, id, archived) => chat?.archiveFolder(Number(id), Boolean(archived)));
ipcMain.handle('folders:collapse', (_event, id, collapsed) => chat?.collapseFolder(Number(id), Boolean(collapsed)));
ipcMain.handle('folders:delete', (_event, id) => chat?.deleteFolder(Number(id)));

// ---------- Персонализация → Профили (storage/profiles/<slug>/: отличия от storage/*.json) ----------

const profiles = new Profiles({ storageDir: path.join(ROOT, 'storage') });
ipcMain.handle('profiles:get', (_event, slug) => profileView(profiles, String(slug ?? BASE_SLUG)));
ipcMain.handle('profiles:save', (_event, slug, data) => {
  profiles.save(String(slug), data);
  return profileView(profiles, String(slug));
});
ipcMain.handle('profiles:clone', (_event, from, slug) => profileView(profiles, profiles.clone(String(from), String(slug))));
ipcMain.handle('profiles:delete', (_event, slug) => {
  profiles.remove(String(slug));
  return profileView(profiles, BASE_SLUG);
});

// ---------- Свойства проекта / папки / чата ----------

ipcMain.handle('settings:get', (_event, kind, id) => chat?.settings(kindOf(kind), Number(id)));
ipcMain.handle('settings:save', (_event, kind, id, values) => chat?.saveSettings(kindOf(kind), Number(id), values ?? {}));
ipcMain.handle('settings:apply-profile', (_event, kind, id, slug) => chat?.applyProfile(kindOf(kind), Number(id), String(slug)));
// Выбор рабочего каталога — системный диалог выбора папки
ipcMain.handle('settings:pick-dir', async (event, current) => {
  const win = senderWindow(event);
  /** @type {Electron.OpenDialogOptions} */
  const opts = { properties: ['openDirectory'], defaultPath: typeof current === 'string' ? current : undefined };
  const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
  return res.canceled ? null : (res.filePaths[0] ?? null);
});

app.whenReady().then(() => {
  fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
  store = new Store(DB_FILE);
  chat = new ChatService(store, broadcast, { codec: createCodec(nativeImage), profiles });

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
