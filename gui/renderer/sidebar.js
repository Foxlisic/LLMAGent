// ---------- Боковая панель: папки и чаты ----------
// Дерево строится из window.api.chats.tree(): папки (сворачиваются), чаты в папках, чаты в общей области,
// архив отдельным разделом. Меню «…»: переименовать (прямо в строке), в архив / вернуть, удалить (с
// подтверждением). Чаты перетаскиваются мышью в папку и обратно в общую область.
// Открытие чата — openChat() из renderer.js; после любых изменений main шлёт chats:changed → loadTree().

const chatsApi = window.api.chats;
const foldersApi = window.api.folders;

const treeEl = document.getElementById('tree');
const archiveTreeEl = document.getElementById('archive-tree');
const archiveSection = document.getElementById('section-archive');
const archiveCount = document.getElementById('archive-count');
const menuEl = document.getElementById('menu');

/** Последний tree() из main: {folders, chats, busy} */
let tree = { folders: [], chats: [], busy: [] };

function node(tag, className, text) {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text) n.textContent = text;
  return n;
}

function icon(name, extra = '') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', `icon ${extra}`.trim());
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

function findChat(id) {
  return tree.chats.find((c) => c.id === id) ?? null;
}

function findFolder(id) {
  return tree.folders.find((f) => f.id === id) ?? null;
}

// Чат «в архиве», если он сам в архиве или его папка
function isArchived(chat) {
  return chat.archived || (chat.folder_id !== null && Boolean(findFolder(chat.folder_id)?.archived));
}

async function loadTree() {
  tree = await chatsApi.tree();
  renderTree();
  return tree;
}

// Ошибка действия (пустое название и т.п.) — в консоль; список всё равно перечитаем
async function act(promise) {
  try {
    return await promise;
  } catch (err) {
    console.error(err);
    return null;
  } finally {
    await loadTree();
  }
}

// ---------- Отрисовка ----------

function renderTree() {
  const busy = new Set(tree.busy);
  const active = tree.folders.filter((f) => !f.archived);
  const rootChats = tree.chats.filter((c) => !c.archived && c.folder_id === null);

  const items = active.map((f) => renderFolder(f, tree.chats.filter((c) => c.folder_id === f.id && !c.archived), busy, false));
  const root = node('ul', 'tree-children tree-root');
  root.dataset.drop = 'root';
  for (const c of rootChats) root.append(renderChat(c, busy, false));
  if (rootChats.length === 0 && active.length > 0) root.append(node('li', 'tree-hint', 'Перетащите чат сюда — вне папок'));
  treeEl.replaceChildren(...items, root);

  // архив: папки в архиве (со всеми чатами) и архивные чаты из обычных папок и общей области
  const archivedFolders = tree.folders.filter((f) => f.archived);
  const archivedChats = tree.chats.filter((c) => c.archived && !findFolder(c.folder_id ?? -1)?.archived);
  const archive = archivedFolders.map((f) => renderFolder(f, tree.chats.filter((c) => c.folder_id === f.id), busy, true));
  const loose = node('ul', 'tree-children tree-root');
  for (const c of archivedChats) loose.append(renderChat(c, busy, true));
  archiveTreeEl.replaceChildren(...archive, loose);
  const count = archivedFolders.length + archivedChats.length;
  archiveSection.hidden = count === 0;
  archiveCount.textContent = String(count);

  markActive();
}

function renderFolder(folder, chats, busy, archived) {
  const group = node('div', `tree-group collapsible${folder.collapsed ? ' collapsed' : ''}`);
  group.dataset.folder = folder.id;
  if (!archived) group.dataset.drop = String(folder.id);

  const row = node('div', 'tree-item tree-project');
  row.tabIndex = 0;
  row.setAttribute('role', 'button');
  row.setAttribute('aria-expanded', String(!folder.collapsed));
  row.dataset.toggle = '';
  const label = node('span', 'label truncate', folder.title);
  row.append(icon('chevron', 'icon-sm chevron'), icon('folder'), label, moreButton(() => folderMenu(folder, archived)));
  row.addEventListener('click', (e) => {
    if (e.target.closest('.item-more, input')) return;
    const collapsed = group.classList.toggle('collapsed');
    row.setAttribute('aria-expanded', String(!collapsed));
    foldersApi.collapse(folder.id, collapsed).catch(console.error);
  });
  row.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target === row) row.click();
  });

  const list = node('ul', 'tree-children collapsible-body');
  for (const c of chats) list.append(renderChat(c, busy, archived));
  if (chats.length === 0) list.append(node('li', 'tree-hint', archived ? 'Пусто' : 'Пусто — перетащите чат сюда'));
  group.append(row, list);
  return group;
}

function renderChat(chat, busy, archived) {
  const li = node('li');
  const row = node('div', `tree-item tree-chat${busy.has(chat.id) ? ' busy' : ''}`);
  row.tabIndex = 0;
  row.setAttribute('role', 'button');
  row.dataset.chat = chat.id;
  row.title = chat.title;
  if (!archived) {
    row.draggable = true;
    row.addEventListener('dragstart', (e) => {
      closeMenu();
      e.dataTransfer.setData('application/x-chat-id', String(chat.id));
      e.dataTransfer.effectAllowed = 'move';
      row.classList.add('dragging');
    });
    row.addEventListener('dragend', () => row.classList.remove('dragging'));
  }
  row.append(node('span', 'dot'), node('span', 'label truncate', chat.title), moreButton(() => chatMenu(chat, archived)));
  row.addEventListener('click', (e) => {
    if (e.target.closest('.item-more, input')) return;
    openChat(chat.id);
  });
  row.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target === row) openChat(chat.id);
  });
  li.append(row);
  return li;
}

function moreButton(items) {
  const btn = node('button', 'item-more');
  btn.title = 'Действия';
  btn.setAttribute('aria-label', 'Действия');
  btn.append(icon('dots', 'icon-sm'));
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    openMenu(btn, items());
  });
  return btn;
}

// Выделить открытый чат (после перерисовки и при переключении)
function markActive() {
  for (const row of document.querySelectorAll('.tree-chat')) {
    row.classList.toggle('active', Number(row.dataset.chat) === currentChatId);
  }
}

// ---------- Меню «…» ----------

function chatMenu(chat, archived) {
  return [
    { label: 'Переименовать', run: () => renameInline(`.tree-chat[data-chat="${chat.id}"]`, chat.title, (t) => chatsApi.rename(chat.id, t)) },
    archived
      ? { label: 'Вернуть из архива', run: () => act(chatsApi.archive(chat.id, false)) }
      : { label: 'В архив', run: () => act(chatsApi.archive(chat.id, true)) },
    { label: 'Удалить', danger: true, confirm: `Удалить чат «${chat.title}» вместе с перепиской?`, run: () => act(chatsApi.remove(chat.id)) },
  ];
}

function folderMenu(folder, archived) {
  const items = [];
  if (!archived) items.push({ label: 'Новый чат в папке', run: () => newChat(folder.id) });
  items.push(
    { label: 'Переименовать', run: () => renameInline(`.tree-group[data-folder="${folder.id}"] > .tree-project`, folder.title, (t) => foldersApi.rename(folder.id, t)) },
    archived
      ? { label: 'Вернуть из архива', run: () => act(foldersApi.archive(folder.id, false)) }
      : { label: 'В архив (с чатами)', run: () => act(foldersApi.archive(folder.id, true)) },
    { label: 'Удалить папку', danger: true, confirm: `Удалить папку «${folder.title}»? Чаты из неё перейдут в общую область.`, run: () => act(foldersApi.remove(folder.id)) },
  );
  return items;
}

function openMenu(anchor, items) {
  closeMenu();
  const build = (list) => {
    menuEl.replaceChildren(...list.map((item) => {
      const b = node('button', `menu-item${item.danger ? ' danger' : ''}`, item.label);
      b.setAttribute('role', 'menuitem');
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        if (item.confirm) {
          // подтверждение — в том же меню, без системного окна
          menuEl.replaceChildren(node('div', 'menu-text', item.confirm));
          const yes = node('button', 'menu-item danger', 'Удалить');
          const no = node('button', 'menu-item', 'Отмена');
          yes.addEventListener('click', (ev) => { ev.stopPropagation(); closeMenu(); item.run(); });
          no.addEventListener('click', (ev) => { ev.stopPropagation(); closeMenu(); });
          menuEl.append(yes, no);
          no.focus();
          return;
        }
        closeMenu();
        item.run();
      });
      return b;
    }));
  };
  build(items);
  menuEl.hidden = false;
  const r = anchor.getBoundingClientRect();
  const width = menuEl.offsetWidth;
  const height = menuEl.offsetHeight;
  menuEl.style.left = `${Math.max(4, Math.min(r.left, window.innerWidth - width - 4))}px`;
  menuEl.style.top = `${r.bottom + height + 4 > window.innerHeight ? Math.max(4, r.top - height - 4) : r.bottom + 4}px`;
  menuEl.querySelector('button')?.focus();
}

function closeMenu() {
  menuEl.hidden = true;
  menuEl.replaceChildren();
}

document.addEventListener('click', (e) => {
  if (!menuEl.hidden && !menuEl.contains(e.target)) closeMenu();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeMenu();
});
window.addEventListener('blur', closeMenu);
document.querySelector('.sidebar-scroll').addEventListener('scroll', closeMenu, { passive: true });

// ---------- Переименование в строке ----------
// Enter или уход фокуса — сохранить, Esc — отменить; пустое — не сохраняется

function renameInline(selector, current, save) {
  const row = document.querySelector(selector);
  const label = row?.querySelector('.label');
  if (!row || !label) return;
  const input = node('input', 'rename-input');
  input.value = current;
  input.setAttribute('aria-label', 'Название');
  row.draggable = false;
  label.replaceWith(input);
  input.focus();
  input.select();
  let done = false;
  const finish = (ok) => {
    if (done) return;
    done = true;
    const title = input.value.trim();
    if (ok && title !== '' && title !== current) act(save(title));
    else loadTree();
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') finish(true);
    if (e.key === 'Escape') finish(false);
  });
  input.addEventListener('blur', () => finish(true));
  input.addEventListener('click', (e) => e.stopPropagation());
}

// ---------- Перетаскивание чатов: в папку / в общую область ----------

function dropTarget(e) {
  return e.target.closest?.('[data-drop]') ?? null;
}

function clearDropMarks() {
  for (const el of document.querySelectorAll('.drop-over')) el.classList.remove('drop-over');
}

treeEl.addEventListener('dragover', (e) => {
  if (!e.dataTransfer.types.includes('application/x-chat-id')) return;
  const target = dropTarget(e);
  if (!target) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
  clearDropMarks();
  // общая область — подсвечиваем весь список чатов вне папок
  (target === treeEl ? treeEl.querySelector('.tree-root') ?? treeEl : target).classList.add('drop-over');
});

treeEl.addEventListener('dragleave', (e) => {
  if (!treeEl.contains(e.relatedTarget)) clearDropMarks();
});

treeEl.addEventListener('drop', (e) => {
  const target = dropTarget(e);
  clearDropMarks();
  const id = Number(e.dataTransfer.getData('application/x-chat-id'));
  if (!target || !Number.isInteger(id)) return;
  e.preventDefault();
  const folderId = target.dataset.drop === 'root' ? null : Number(target.dataset.drop);
  const chat = findChat(id);
  if (!chat || chat.folder_id === folderId) return;
  act(chatsApi.move(id, folderId));
});

document.addEventListener('dragend', clearDropMarks);

// ---------- Новый чат, новая папка ----------

// Новый чат: в общую область (или в папку). Открытый чат пуст и там же — новый не плодим, просто фокус
async function newChat(folderId = null) {
  const current = findChat(currentChatId);
  if (current && !isArchived(current) && current.folder_id === folderId && messagesEl.childElementCount === 0) {
    input.focus();
    return;
  }
  const chat = await act(chatsApi.create(folderId));
  if (chat) await openChat(chat.id);
}

async function newFolder() {
  const folder = await act(foldersApi.create());
  if (folder) renameInline(`.tree-group[data-folder="${folder.id}"] > .tree-project`, folder.title, (t) => foldersApi.rename(folder.id, t));
}

document.getElementById('btn-new-chat').addEventListener('click', () => newChat());
document.getElementById('btn-new-chat-2').addEventListener('click', () => newChat());
document.getElementById('btn-new-folder').addEventListener('click', (e) => {
  e.stopPropagation();
  newFolder();
});

chatsApi.onChanged(() => onTreeChanged());
