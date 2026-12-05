// ---------- Боковая панель: проекты, папки, чаты, автоматизация ----------
// Дерево строится из window.api.chats.tree(): «Проекты» (у проекта — папки одного уровня и чаты без папки),
// «Чаты» (вне проектов), «Автоматизация» (запуски агентов: чаты с agent, не перетаскиваются), «Архив». Меню «…»: новый чат / папка, свойства, переименовать (прямо в строке),
// в архив / вернуть, удалить (с подтверждением). Чаты перетаскиваются мышью: в проект, в папку, в «Чаты».
// Открытие чата — openChat() из renderer.js, свойства — openSettings() из settings.js; после любых изменений
// main шлёт chats:changed → onTreeChanged().

const chatsApi = window.api.chats;
const projectsApi = window.api.projects;
const foldersApi = window.api.folders;

const projectsEl = document.getElementById('projects-tree');
const automationEl = document.getElementById('automation-tree');
const treeEl = document.getElementById('tree');
const archiveTreeEl = document.getElementById('archive-tree');
const archiveSection = document.getElementById('section-archive');
const archiveCount = document.getElementById('archive-count');
const menuEl = document.getElementById('menu');

/** Последний tree() из main: {projects, folders, chats, busy} */
let tree = { projects: [], folders: [], chats: [], busy: [] };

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
  return id === null ? null : tree.folders.find((f) => f.id === id) ?? null;
}

function findProject(id) {
  return id === null ? null : tree.projects.find((p) => p.id === id) ?? null;
}

// Чат «в архиве», если в архиве он сам, его папка или проект
function isArchived(chat) {
  return chat.archived || Boolean(findFolder(chat.folder_id)?.archived) || Boolean(findProject(chat.project_id)?.archived);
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

// Пока название правят в строке, дерево не перерисовываем (событие chats:changed стёрло бы поле ввода)
let renaming = false;

function renderTree() {
  if (renaming) return;
  const busy = new Set(tree.busy);
  const chatsIn = (pred) => tree.chats.filter(pred);

  // Проекты (не в архиве): папки не в архиве, чаты не в архиве
  projectsEl.replaceChildren(...tree.projects.filter((p) => !p.archived).map((p) => {
    const folders = tree.folders.filter((f) => f.project_id === p.id && !f.archived)
      .map((f) => renderGroup('folder', f, chatsIn((c) => c.folder_id === f.id && !c.archived), busy, false));
    const rootChats = chatsIn((c) => c.project_id === p.id && c.folder_id === null && !c.archived);
    return renderGroup('project', p, rootChats, busy, false, folders);
  }));
  if (projectsEl.childElementCount === 0) projectsEl.append(node('div', 'tree-hint', 'Нет проектов — «+» справа от «Проекты»'));

  // Чаты вне проектов
  const loose = node('ul', 'tree-children tree-root');
  loose.dataset.drop = 'root';
  for (const c of chatsIn((c) => c.project_id === null && !c.archived && !c.agent)) loose.append(renderChat(c, busy, false));
  if (loose.childElementCount === 0) loose.append(node('li', 'tree-hint', 'Перетащите чат сюда — вне проектов'));
  treeEl.replaceChildren(loose);

  // Автоматизация: запуски агентов
  const runs = node('ul', 'tree-children tree-root');
  for (const c of chatsIn((c) => c.agent && !c.archived)) runs.append(renderChat(c, busy, false, false));
  if (runs.childElementCount === 0) runs.append(node('li', 'tree-hint', 'Нет запусков — «+» справа от «Автоматизация»'));
  automationEl.replaceChildren(runs);

  // Архив: проекты целиком; папки в архиве из обычных проектов; архивные чаты, чьи проект и папка не в архиве
  const archived = [];
  for (const p of tree.projects.filter((p) => p.archived)) {
    const folders = tree.folders.filter((f) => f.project_id === p.id)
      .map((f) => renderGroup('folder', f, chatsIn((c) => c.folder_id === f.id), busy, true));
    archived.push(renderGroup('project', p, chatsIn((c) => c.project_id === p.id && c.folder_id === null), busy, true, folders));
  }
  const archivedFolders = tree.folders.filter((f) => f.archived && !findProject(f.project_id)?.archived);
  for (const f of archivedFolders) archived.push(renderGroup('folder', f, chatsIn((c) => c.folder_id === f.id), busy, true));
  const archivedChats = chatsIn((c) => c.archived && !findProject(c.project_id)?.archived && !findFolder(c.folder_id)?.archived);
  const looseArchived = node('ul', 'tree-children tree-root');
  for (const c of archivedChats) looseArchived.append(renderChat(c, busy, true));
  archiveTreeEl.replaceChildren(...archived, looseArchived);
  const count = archived.length + archivedChats.length;
  archiveSection.hidden = count === 0;
  archiveCount.textContent = String(count);

  markActive();
}

// Проект или папка: строка (сворачивает) и список — папки проекта, потом чаты
function renderGroup(kind, item, chats, busy, archived, subgroups = []) {
  const group = node('div', `tree-group tree-${kind}-group collapsible${item.collapsed ? ' collapsed' : ''}`);
  group.dataset[kind] = item.id;
  if (!archived) group.dataset.drop = `${kind === 'project' ? 'p' : 'f'}:${item.id}`;

  const row = node('div', `tree-item tree-project tree-${kind}`);
  row.tabIndex = 0;
  row.setAttribute('role', 'button');
  row.setAttribute('aria-expanded', String(!item.collapsed));
  row.dataset.toggle = '';
  row.title = item.title;
  const menu = kind === 'project' ? () => projectMenu(item, archived) : () => folderMenu(item, archived);
  row.append(icon('chevron', 'icon-sm chevron'), icon(kind === 'project' ? 'project' : 'folder'),
    node('span', 'label truncate', item.title), moreButton(menu));
  const api = kind === 'project' ? projectsApi : foldersApi;
  row.addEventListener('click', (e) => {
    if (e.target.closest('.item-more, input')) return;
    const collapsed = group.classList.toggle('collapsed');
    row.setAttribute('aria-expanded', String(!collapsed));
    api.collapse(item.id, collapsed).catch(console.error);
  });
  row.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target === row) row.click();
  });

  const list = node('ul', 'tree-children collapsible-body');
  for (const g of subgroups) {
    const li = node('li');
    li.append(g);
    list.append(li);
  }
  for (const c of chats) list.append(renderChat(c, busy, archived));
  if (list.childElementCount === 0) list.append(node('li', 'tree-hint', archived ? 'Пусто' : 'Пусто — перетащите чат сюда'));
  group.append(row, list);
  return group;
}

function renderChat(chat, busy, archived, draggable = !chat.agent) {
  const li = node('li');
  const row = node('div', `tree-item tree-chat${busy.has(chat.id) ? ' busy' : ''}`);
  row.tabIndex = 0;
  row.setAttribute('role', 'button');
  row.dataset.chat = chat.id;
  row.title = chat.agent ? `${chat.title} — агент ${chat.agent}` : chat.title;
  if (!archived && draggable) {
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

const projectRow = (id) => `.tree-project-group[data-project="${id}"] > .tree-project`;
const folderRow = (id) => `.tree-folder-group[data-folder="${id}"] > .tree-project`;
const chatRow = (id) => `.tree-chat[data-chat="${id}"]`;

function chatMenu(chat, archived) {
  return [
    { label: 'Свойства…', run: () => openSettings('chat', chat.id) },
    { label: 'Экспорт истории (отладка)', run: () => exportHistory(chat.id) },
    { label: 'Переименовать', run: () => renameInline(chatRow(chat.id), chat.title, (t) => chatsApi.rename(chat.id, t)) },
    archived
      ? { label: 'Вернуть из архива', run: () => act(chatsApi.archive(chat.id, false)) }
      : { label: 'В архив', run: () => act(chatsApi.archive(chat.id, true)) },
    { label: 'Удалить', danger: true, confirm: `Удалить чат «${chat.title}» вместе с перепиской?`, run: () => act(chatsApi.remove(chat.id)) },
  ];
}

function folderMenu(folder, archived) {
  const items = [];
  if (!archived) items.push({ label: 'Новый чат в папке', run: () => newChat(folder.project_id, folder.id) });
  const projectArchived = Boolean(findProject(folder.project_id)?.archived);
  items.push(
    { label: 'Свойства папки…', run: () => openSettings('folder', folder.id) },
    { label: 'Переименовать', run: () => renameInline(folderRow(folder.id), folder.title, (t) => foldersApi.rename(folder.id, t)) },
  );
  if (!archived) items.push({ label: 'В архив (с чатами)', run: () => act(foldersApi.archive(folder.id, true)) });
  else if (!projectArchived) items.push({ label: 'Вернуть из архива', run: () => act(foldersApi.archive(folder.id, false)) });
  items.push({
    label: 'Удалить папку', danger: true,
    confirm: `Удалить папку «${folder.title}»? Чаты из неё перейдут в корень проекта.`,
    run: () => act(foldersApi.remove(folder.id)),
  });
  return items;
}

function projectMenu(project, archived) {
  const items = [];
  if (!archived) {
    items.push(
      { label: 'Новый чат в проекте', run: () => newChat(project.id) },
      { label: 'Новая папка', run: () => newFolder(project.id) },
    );
  }
  items.push(
    { label: 'Свойства проекта…', run: () => openSettings('project', project.id) },
    { label: 'Переименовать', run: () => renameInline(projectRow(project.id), project.title, (t) => projectsApi.rename(project.id, t)) },
    archived
      ? { label: 'Вернуть из архива', run: () => act(projectsApi.archive(project.id, false)) }
      : { label: 'В архив (со всем содержимым)', run: () => act(projectsApi.archive(project.id, true)) },
    {
      label: 'Удалить проект', danger: true,
      confirm: `Удалить проект «${project.title}» и его папки? Чаты перейдут в «Чаты» (вне проектов).`,
      run: () => act(projectsApi.remove(project.id)),
    },
  );
  return items;
}

function openMenu(anchor, items) {
  closeMenu();
  menuEl.replaceChildren(...items.map((item) => {
    if (item.header) return node('div', 'menu-header', item.header);
    if (item.separator) return node('div', 'menu-separator');
    const b = node('button', `menu-item${item.danger ? ' danger' : ''}${item.checked !== undefined ? ' menu-check' : ''}`);
    b.type = 'button';
    if (item.checked !== undefined) {
      b.setAttribute('role', 'menuitemradio');
      b.setAttribute('aria-checked', String(item.checked));
    }
    b.append(node('span', 'menu-label', item.label));
    if (item.hint) b.append(node('span', 'menu-hint', item.hint));
    if (item.checked === undefined) b.setAttribute('role', 'menuitem');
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
  menuEl.hidden = false;
  const r = anchor.getBoundingClientRect();
  const width = menuEl.offsetWidth;
  const height = menuEl.offsetHeight;
  menuEl.style.left = `${Math.max(4, Math.min(r.left, window.innerWidth - width - 4))}px`;
  menuEl.style.top = `${r.bottom + height + 4 > window.innerHeight ? Math.max(4, r.top - height - 4) : r.bottom + 4}px`;
  (menuEl.querySelector('[aria-checked=true]') ?? menuEl.querySelector('button'))?.focus();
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
  renaming = true;
  label.replaceWith(input);
  input.focus();
  input.select();
  let done = false;
  const finish = (ok) => {
    if (done) return;
    done = true;
    renaming = false;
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

// ---------- Перетаскивание чатов: в проект, в папку, в «Чаты» ----------
// data-drop: root — вне проектов, p:<id> — корень проекта, f:<id> — папка

function dropTarget(e) {
  return e.target.closest?.('[data-drop]') ?? null;
}

function clearDropMarks() {
  for (const el of document.querySelectorAll('.drop-over')) el.classList.remove('drop-over');
}

function parseDrop(value) {
  if (value === 'root') return { projectId: null, folderId: null };
  const [kind, id] = value.split(':');
  if (kind === 'p') return { projectId: Number(id), folderId: null };
  const folder = findFolder(Number(id));
  return folder ? { projectId: folder.project_id, folderId: folder.id } : null;
}

for (const area of [projectsEl, treeEl]) {
  area.addEventListener('dragover', (e) => {
    if (!e.dataTransfer.types.includes('application/x-chat-id')) return;
    const target = dropTarget(e);
    if (!target) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    clearDropMarks();
    (target === treeEl ? treeEl.querySelector('.tree-root') ?? treeEl : target).classList.add('drop-over');
  });
  area.addEventListener('dragleave', (e) => {
    if (!area.contains(e.relatedTarget)) clearDropMarks();
  });
  area.addEventListener('drop', (e) => {
    const target = dropTarget(e);
    clearDropMarks();
    const id = Number(e.dataTransfer.getData('application/x-chat-id'));
    if (!target || !Number.isInteger(id)) return;
    e.preventDefault();
    const place = parseDrop(target.dataset.drop);
    const chat = findChat(id);
    if (!place || !chat || (chat.project_id === place.projectId && chat.folder_id === place.folderId)) return;
    act(chatsApi.move(id, place.projectId, place.folderId));
  });
}

document.addEventListener('dragend', clearDropMarks);

// ---------- Экспорт истории ----------
// storage/sessions/<id>.json — что видит модель; сообщение над полем ввода с кнопкой «Показать в папке»

async function exportHistory(chatId) {
  try {
    const file = await chatsApi.exportHistory(chatId);
    showNotice(`История сохранена: ${file}`, 'Показать в папке', () => chatsApi.showExport(file));
  } catch (err) {
    showNotice(`Экспорт не удался: ${String(err?.message ?? err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')}`);
  }
}

// ---------- Новый чат, папка, проект ----------

// Новый чат: вне проектов, в проект или в папку. Открытый чат пуст и там же — новый не плодим, просто фокус
async function newChat(projectId = null, folderId = null) {
  const current = findChat(currentChatId);
  if (current && !isArchived(current) && current.project_id === projectId && current.folder_id === folderId
      && messagesEl.childElementCount === 0) {
    showChatView();
    input.focus();
    return;
  }
  const chat = await act(chatsApi.create(projectId, folderId));
  if (chat) await openChat(chat.id);
}

async function newFolder(projectId) {
  const folder = await act(foldersApi.create(projectId));
  if (folder) renameInline(folderRow(folder.id), folder.title, (t) => foldersApi.rename(folder.id, t));
}

async function newProject() {
  const project = await act(projectsApi.create());
  if (project) renameInline(projectRow(project.id), project.title, (t) => projectsApi.rename(project.id, t));
}

document.getElementById('btn-new-chat').addEventListener('click', () => newChat());
document.getElementById('btn-new-chat-2').addEventListener('click', () => newChat());
document.getElementById('btn-new-chat-3').addEventListener('click', (e) => {
  e.stopPropagation();
  newChat();
});
document.getElementById('btn-new-project').addEventListener('click', (e) => {
  e.stopPropagation();
  newProject();
});

// ---------- Автоматизация: новый запуск агента ----------
// Окно: агент из agents/ (выпадающий список) и папка проекта (вручную или «Открыть…»); «Создать» — новый чат
// агента с его приветствием и кнопками

const runModal = document.getElementById('run-modal');
const runAgent = document.getElementById('run-agent');
const runRoot = document.getElementById('run-root');
const runError = document.getElementById('run-error');
let runAgents = [];

function runFail(err) {
  runError.textContent = err ? String(err?.message ?? err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : '';
  runError.hidden = !err;
}

function showRunDesc() {
  const a = runAgents.find((x) => x.name === runAgent.value);
  document.getElementById('run-agent-desc').textContent = a ? a.description : '';
}

async function openRunModal() {
  closeMenu();
  runFail(null);
  try {
    runAgents = await window.api.agents.list();
  } catch (err) {
    runAgents = [];
    runFail(err);
  }
  runAgent.replaceChildren(...runAgents.map((a) => {
    const o = node('option', null, a.title.includes(a.name) ? a.title : `${a.title} (${a.name})`);
    o.value = a.name;
    return o;
  }));
  if (runAgents.length === 0 && runError.hidden) runFail('Агентов нет: папка agents/ пуста');
  document.getElementById('run-create').disabled = runAgents.length === 0;
  showRunDesc();
  runModal.hidden = false;
  (runRoot.value ? runAgent : runRoot).focus();
}

function closeRunModal() {
  runModal.hidden = true;
}

runAgent.addEventListener('change', showRunDesc);
runRoot.addEventListener('input', () => runFail(null));
document.getElementById('run-pick').addEventListener('click', async () => {
  try {
    const dir = await window.api.settings.pickDir(runRoot.value.trim() || null);
    if (dir) runRoot.value = dir;
  } catch (err) {
    runFail(err);
  }
});
document.getElementById('run-cancel').addEventListener('click', closeRunModal);
runModal.addEventListener('mousedown', (e) => {
  if (e.target === runModal) closeRunModal();
});
runModal.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    e.stopPropagation();
    closeRunModal();
  }
});
document.getElementById('run-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  runFail(null);
  try {
    const chat = await window.api.agents.create(runAgent.value, runRoot.value.trim());
    closeRunModal();
    await loadTree();
    await openChat(chat.id);
  } catch (err) {
    runFail(err);
  }
});
document.getElementById('btn-new-run').addEventListener('click', (e) => {
  e.stopPropagation();
  openRunModal();
});

chatsApi.onChanged(() => onTreeChanged());
