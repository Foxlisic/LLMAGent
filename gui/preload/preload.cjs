// Мост окна и главного процесса (CommonJS: preload в песочнице Chromium не может быть ES-модулем).
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  getVersion: () => ipcRenderer.invoke('app:get-version'),
  // { markdown_ms, maximized } — из storage/config.json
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
    // images: [{name, data: Uint8Array}] — картинки к вопросу
    send: (chatId, text, images = []) => ipcRenderer.invoke('chat:send', chatId, text, images),
    // PNG картинки (Uint8Array)
    image: (id) => ipcRenderer.invoke('chat:image', id),
    // { chatId, image } — картинка распознана (описание, status)
    onImage: (callback) => subscribe('chat:image', callback),
    // { chatId, messageId, image } — картинка к ответу (show_image)
    onAttach: (callback) => subscribe('chat:attach', callback),
    stop: (chatId) => ipcRenderer.send('chat:stop', chatId),
    // панель контекста: { map, busySince } — карта контекста чата (map: null — сеанса ещё нет)
    context: (chatId) => ipcRenderer.invoke('chat:context', chatId),
    // { chatId, map } — контекст изменился (перед каждым запросом к модели и после ответа)
    onContext: (callback) => subscribe('chat:context', callback),

    // { chatId, messageId, content, reasoning } — очередной кусок ответа
    onDelta: (callback) => subscribe('chat:delta', callback),
    // { chatId, messageId, step } — шаг агента (вызов инструмента и т.п.), новый или обновлённый по step.id
    onStep: (callback) => subscribe('chat:step', callback),
    // { chatId, messageId, status, error, stats, actions } — ответ завершён; actions — кнопки под ответом (агент)
    onDone: (callback) => subscribe('chat:done', callback),
  },

  // Боковая панель: проекты, папки (внутри проекта), чаты. Любое изменение (и из другого окна) — событие
  // onChanged → заново tree()
  chats: {
    tree: () => ipcRenderer.invoke('chats:tree'),
    create: (projectId = null, folderId = null) => ipcRenderer.invoke('chats:create', projectId, folderId),
    rename: (id, title) => ipcRenderer.invoke('chats:rename', id, title),
    archive: (id, archived) => ipcRenderer.invoke('chats:archive', id, archived),
    move: (id, projectId, folderId = null) => ipcRenderer.invoke('chats:move', id, projectId, folderId),
    remove: (id) => ipcRenderer.invoke('chats:delete', id),
    // отладка: история, как её видит модель → storage/sessions/<id>.json (путь к файлу)
    exportHistory: (id) => ipcRenderer.invoke('chats:export', id),
    showExport: (file) => ipcRenderer.invoke('chats:show-export', file),
    onChanged: (callback) => subscribe('chats:changed', callback),
  },

  // Автоматизация: агенты из agents/ ({name, title, description, version}); запуск — чат с агентом и папкой проекта
  agents: {
    list: () => ipcRenderer.invoke('agents:list'),
    create: (name, root) => ipcRenderer.invoke('agents:create', name, root),
  },

  projects: {
    create: (title) => ipcRenderer.invoke('projects:create', title),
    rename: (id, title) => ipcRenderer.invoke('projects:rename', id, title),
    archive: (id, archived) => ipcRenderer.invoke('projects:archive', id, archived),
    collapse: (id, collapsed) => ipcRenderer.invoke('projects:collapse', id, collapsed),
    remove: (id) => ipcRenderer.invoke('projects:delete', id),
  },

  folders: {
    create: (projectId, title) => ipcRenderer.invoke('folders:create', projectId, title),
    rename: (id, title) => ipcRenderer.invoke('folders:rename', id, title),
    archive: (id, archived) => ipcRenderer.invoke('folders:archive', id, archived),
    collapse: (id, collapsed) => ipcRenderer.invoke('folders:collapse', id, collapsed),
    remove: (id) => ipcRenderer.invoke('folders:delete', id),
  },

  // Персонализация → Профили: { slug, readonly, list, data, base, meta }
  profiles: {
    get: (slug) => ipcRenderer.invoke('profiles:get', slug),
    save: (slug, data) => ipcRenderer.invoke('profiles:save', slug, data),
    clone: (from, slug) => ipcRenderer.invoke('profiles:clone', from, slug),
    remove: (slug) => ipcRenderer.invoke('profiles:delete', slug),
  },

  // Свойства: kind — 'project' | 'folder' | 'chat'
  settings: {
    get: (kind, id) => ipcRenderer.invoke('settings:get', kind, id),
    save: (kind, id, values) => ipcRenderer.invoke('settings:save', kind, id, values),
    // свойства заменяются значениями профиля целиком
    applyProfile: (kind, id, slug) => ipcRenderer.invoke('settings:apply-profile', kind, id, slug),
    pickDir: (current) => ipcRenderer.invoke('settings:pick-dir', current),
  },
});

// Подписка на событие из main; возвращает функцию для отписки
function subscribe(channel, callback) {
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}
