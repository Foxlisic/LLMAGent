// Мост окна и главного процесса (CommonJS: preload в песочнице Chromium не может быть ES-модулем).
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  getVersion: () => ipcRenderer.invoke('app:get-version'),
  // { markdown_ms } — из storage/config.json
  uiSettings: () => ipcRenderer.invoke('app:ui-settings'),

  window: {
    minimize: () => ipcRenderer.send('window:minimize'),
    toggleMaximize: () => ipcRenderer.send('window:toggle-maximize'),
    close: () => ipcRenderer.send('window:close'),
    isMaximized: () => ipcRenderer.invoke('window:is-maximized'),

    // Подписка на смену состояния; возвращает функцию для отписки
    onMaximizedChange: (callback) => {
      const listener = (_event, isMaximized) => callback(isMaximized);
      ipcRenderer.on('window:maximized-changed', listener);
      return () => ipcRenderer.removeListener('window:maximized-changed', listener);
    },
  },

  chat: {
    history: (chatId) => ipcRenderer.invoke('chat:history', chatId),
    send: (chatId, text) => ipcRenderer.invoke('chat:send', chatId, text),
    stop: (chatId) => ipcRenderer.send('chat:stop', chatId),

    // { chatId, messageId, content, reasoning } — очередной кусок ответа
    onDelta: (callback) => subscribe('chat:delta', callback),
    // { chatId, messageId, step } — шаг агента (вызов инструмента и т.п.), новый или обновлённый по step.id
    onStep: (callback) => subscribe('chat:step', callback),
    // { chatId, messageId, status, error, stats } — ответ завершён
    onDone: (callback) => subscribe('chat:done', callback),
  },

  // Боковая панель: папки и чаты. Любое изменение (и из другого окна) — событие onChanged → заново tree()
  chats: {
    tree: () => ipcRenderer.invoke('chats:tree'),
    create: (folderId = null) => ipcRenderer.invoke('chats:create', folderId),
    rename: (id, title) => ipcRenderer.invoke('chats:rename', id, title),
    archive: (id, archived) => ipcRenderer.invoke('chats:archive', id, archived),
    move: (id, folderId) => ipcRenderer.invoke('chats:move', id, folderId),
    remove: (id) => ipcRenderer.invoke('chats:delete', id),
    onChanged: (callback) => subscribe('chats:changed', callback),
  },

  folders: {
    create: (title) => ipcRenderer.invoke('folders:create', title),
    rename: (id, title) => ipcRenderer.invoke('folders:rename', id, title),
    archive: (id, archived) => ipcRenderer.invoke('folders:archive', id, archived),
    collapse: (id, collapsed) => ipcRenderer.invoke('folders:collapse', id, collapsed),
    remove: (id) => ipcRenderer.invoke('folders:delete', id),
  },
});

// Подписка на событие из main; возвращает функцию для отписки
function subscribe(channel, callback) {
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}
