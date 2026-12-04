// ---------- Панель заголовка ----------

const winApi = window.api.window;

document.getElementById('titlebar-title').textContent = document.title;

document.getElementById('btn-minimize').addEventListener('click', () => winApi.minimize());
document.getElementById('btn-maximize').addEventListener('click', () => winApi.toggleMaximize());
document.getElementById('btn-close').addEventListener('click', () => winApi.close());

const btnMaximize = document.getElementById('btn-maximize');

function setMaximized(isMaximized) {
  document.body.classList.toggle('maximized', isMaximized);
  const label = isMaximized ? 'Восстановить' : 'Развернуть';
  btnMaximize.title = label;
  btnMaximize.setAttribute('aria-label', label);
}

winApi.isMaximized().then(setMaximized);
winApi.onMaximizedChange(setMaximized);

window.api.getVersion().then((version) => {
  document.getElementById('version').textContent = version;
});

// ---------- Боковая панель: свернуть / развернуть ----------

const sidebar = document.getElementById('sidebar');
const btnSidebar = document.getElementById('btn-sidebar');

btnSidebar.addEventListener('click', () => {
  const collapsed = sidebar.classList.toggle('collapsed');
  const label = collapsed ? 'Развернуть панель' : 'Свернуть панель';
  btnSidebar.title = label;
  btnSidebar.setAttribute('aria-label', label);
  btnSidebar.setAttribute('aria-expanded', String(!collapsed));
});

// ---------- Сворачиваемые блоки ----------
// Кнопка с атрибутом data-toggle переключает класс collapsed
// у ближайшего родителя .collapsible

document.querySelectorAll('[data-toggle]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const block = btn.closest('.collapsible');
    const collapsed = block.classList.toggle('collapsed');
    btn.setAttribute('aria-expanded', String(!collapsed));
  });
});

// ---------- Чат ----------

const chatApi = window.api.chat;
const CURRENT_KEY = 'agentAsk.currentChat'; // открытый чат — между запусками (localStorage окна)
let currentChatId = null;       // открытый чат; события других чатов окно пропускает

const chatScroll = document.getElementById('chat-scroll');
const messagesEl = document.getElementById('messages');
const input = document.getElementById('composer-input');
const btnSend = document.getElementById('btn-send');

let streamingId = null;         // id ответа открытого чата, который сейчас генерируется

// Сырой Markdown ответов, которые сейчас приходят потоком: messageId -> текст.
// Перерисовка Markdown — не чаще RENDER_INTERVAL_MS (≈3 раза в секунду), а не на каждый кусок: бережём CPU.
// Размышления и шаги агента дописываются сразу (это просто текст / карточки).
const RENDER_INTERVAL_MS = 333;
const rawText = new Map();
const dirty = new Set();
let renderTimer = null;
let lastRender = 0;

const STATUS_TEXT = {
  stopped: 'Остановлено',
  interrupted: 'Генерация прервана (приложение было закрыто)',
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

// Прижата ли лента к низу — тогда при новом тексте прокручиваем дальше
function isAtBottom() {
  return chatScroll.scrollHeight - chatScroll.scrollTop - chatScroll.clientHeight < 40;
}

// Прокрутка — сразу, без анимации
function scrollToBottom() {
  chatScroll.scrollTop = chatScroll.scrollHeight;
  updateScrollDown();
}

// «Вниз» — только если лента не помещается по высоте и мы не внизу
const btnScrollDown = document.getElementById('btn-scroll-down');

function updateScrollDown() {
  const overflow = chatScroll.scrollHeight > chatScroll.clientHeight + 1;
  btnScrollDown.hidden = !overflow || isAtBottom();
}

btnScrollDown.addEventListener('click', scrollToBottom);
chatScroll.addEventListener('scroll', updateScrollDown, { passive: true });
new ResizeObserver(updateScrollDown).observe(chatScroll);

function renderMessage(m) {
  const node = el('article', `message message-${m.role}`);
  node.dataset.id = m.id;

  if (m.role === 'assistant') {
    const reasoning = el('details', 'message-reasoning');
    reasoning.append(el('summary', null, 'Размышления'), el('div', 'message-reasoning-text', m.reasoning));
    reasoning.hidden = !m.reasoning;
    node.append(reasoning);

    // шаги агента видны всегда, даже при свёрнутых «Размышлениях»
    const steps = el('div', 'message-steps');
    for (const step of m.steps ?? []) steps.append(renderStep(step));
    steps.hidden = steps.childElementCount === 0;
    node.append(steps);
  }

  if (m.role === 'assistant') {
    const text = el('div', 'message-text markdown');
    // ответ из истории уже целиком: подсветка всех блоков кода сразу
    text.innerHTML = renderMarkdown(m.content, { final: m.status !== 'streaming' });
    node.append(text);
  } else {
    node.append(el('div', 'message-text', m.content));
  }
  setStatus(node, m.status, m.error);
  if (m.stats) setStats(node, m.stats);
  return node;
}

// ---------- Шаги агента (G3) ----------
// Инструмент: свёрнутая карточка «[Чтение оглавления] "ISSUE.md" → 303 симв.», внутри — аргументы и результат.
// Песочница и контекст — строка-заметка.

const STEP_KIND = { sandbox: 'Песочница', context: 'Контекст' };

function renderStep(step) {
  if (step.kind !== 'tool') {
    const note = el('div', 'step step-note', `[${STEP_KIND[step.kind] ?? step.kind}] ${step.text}`);
    note.dataset.step = step.id;
    return note;
  }
  const card = el('details', `step step-tool step-${step.status}`);
  card.dataset.step = step.id;
  fillToolStep(card, step);
  return card;
}

function fillToolStep(card, step) {
  card.className = `step step-tool step-${step.status}`;
  const summary = el('summary');
  summary.append(el('span', 'step-label', `[${step.label}]`));
  if (step.brief) summary.append(' ', el('span', 'step-brief', step.brief));
  summary.append(' ', el('span', 'step-summary', step.status === 'running' ? '…' : `→ ${step.summary}`));
  summary.title = step.name;

  const body = el('div', 'step-body');
  body.append(el('div', 'step-caption', `${step.name} — аргументы`), el('pre', 'step-pre', prettyArgs(step.args)));
  if (step.status !== 'running') {
    const caption = step.truncated ? 'результат (начало)' : 'результат';
    body.append(el('div', 'step-caption', caption), el('pre', 'step-pre', step.result || '—'));
  }
  card.replaceChildren(summary, body);
}

function prettyArgs(args) {
  try {
    return JSON.stringify(JSON.parse(args || '{}'), null, 2);
  } catch {
    return args;
  }
}

function upsertStep(node, step) {
  const list = node.querySelector('.message-steps');
  const old = list.querySelector(`[data-step="${CSS.escape(step.id)}"]`);
  if (old && step.kind === 'tool') {
    fillToolStep(old, step); // open (раскрыта ли карточка) сохраняется
  } else if (old) {
    old.replaceWith(renderStep(step));
  } else {
    list.append(renderStep(step));
  }
  list.hidden = false;
}

// ---------- Статистика ответа ----------
// «12.3 с · 1530 → 220 токенов · 18 ток/с · контекст 37%»

function statsText(s) {
  const parts = [`${s.seconds.toFixed(1)} с`];
  if (s.prompt_tokens !== null && s.completion_tokens !== null) {
    parts.push(`${s.prompt_tokens} → ${s.completion_tokens} токенов`);
  }
  if (s.tps !== null) parts.push(`${s.tps} ток/с`);
  if (s.context_limit > 0) parts.push(`контекст ${s.context_pct}%`);
  if (s.compacted > 0) parts.push(`сжато −${s.compacted} симв.`);
  return parts.join(' · ');
}

function statsTitle(s) {
  const lines = [`finish: ${s.finish ?? '—'}`];
  if (s.context_limit > 0) lines.push(`контекст ~${s.context_used} из ${s.context_limit} токенов`);
  return lines.join('\n');
}

function setStats(node, stats) {
  node.querySelector('.message-meta')?.remove();
  const meta = el('div', 'message-meta', statsText(stats));
  meta.title = statsTitle(stats);
  node.append(meta);
}

function findMessage(id) {
  return messagesEl.querySelector(`.message[data-id="${id}"]`);
}

function setStatus(node, status, error) {
  node.classList.toggle('streaming', status === 'streaming');
  node.querySelector('.message-status')?.remove();

  let text = STATUS_TEXT[status];
  if (status === 'error') text = `Ошибка: ${error}`;
  if (text) node.append(el('div', `message-status ${status === 'error' ? 'error' : ''}`, text));
}

// Перерисовать Markdown изменившихся ответов — не чаще раза в RENDER_INTERVAL_MS
function scheduleRender(messageId) {
  dirty.add(messageId);
  if (renderTimer !== null) return;
  const wait = Math.max(0, lastRender + RENDER_INTERVAL_MS - Date.now());
  renderTimer = setTimeout(() => flushRender(), wait);
}

// final — ответ закончен: подсветить и незакрытый блок кода в конце (если модель не закрыла ```)
function flushRender(final = false) {
  if (renderTimer !== null) clearTimeout(renderTimer);
  renderTimer = null;
  lastRender = Date.now();
  const stick = isAtBottom();
  for (const id of dirty) {
    const node = findMessage(id);
    if (node) node.querySelector('.message-text').innerHTML = renderMarkdown(rawText.get(id), { final });
  }
  dirty.clear();
  if (stick) scrollToBottom();
  else updateScrollDown();
}

function setBusy(busy) {
  btnSend.classList.toggle('busy', busy);
  const label = busy ? 'Остановить' : 'Отправить';
  btnSend.title = label;
  btnSend.setAttribute('aria-label', label);
  updateSendButton();
}

function updateSendButton() {
  btnSend.disabled = !streamingId && !input.value.trim();
}

// ---------- Открыть чат ----------
// История из main (ответ в работе — в текущем состоянии); дальше его куски идут событиями chat:delta

let openSeq = 0;

async function openChat(chatId) {
  const seq = ++openSeq;
  let data;
  try {
    data = await chatApi.history(chatId);
  } catch (err) {
    console.error(err);
    return;
  }
  if (seq !== openSeq) return; // пока ждали, открыли другой чат

  currentChatId = chatId;
  try {
    localStorage.setItem(CURRENT_KEY, String(chatId));
  } catch {
    // нет хранилища — откроется последний чат
  }
  if (renderTimer !== null) clearTimeout(renderTimer);
  renderTimer = null;
  rawText.clear();
  dirty.clear();

  messagesEl.replaceChildren(...data.messages.map(renderMessage));
  const live = data.messages.find((m) => m.status === 'streaming');
  streamingId = live?.id ?? null;
  if (live) rawText.set(live.id, live.content);
  setBusy(streamingId !== null);
  updateHeader();
  markActive();
  scrollToBottom();
  input.focus();
}

// Хлебные крошки: «Папка / Чат» (в общей области — только чат); щелчок по названию — меню чата
function updateHeader() {
  const chat = findChat(currentChatId);
  const folder = chat?.folder_id != null ? findFolder(chat.folder_id) : null;
  document.getElementById('crumb-title').textContent = chat?.title ?? '';
  document.getElementById('crumb-folder').textContent = folder?.title ?? '';
  document.getElementById('crumb-folder').hidden = !folder;
  document.getElementById('crumb-sep').hidden = !folder;
}

document.getElementById('crumb-chat').addEventListener('click', (e) => {
  e.stopPropagation();
  const chat = findChat(currentChatId);
  if (chat) openMenu(e.currentTarget, chatMenu(chat, isArchived(chat)));
});

// Список изменился (здесь или в другом окне): открытый чат удалён — открыть другой
async function onTreeChanged() {
  await loadTree();
  if (findChat(currentChatId)) {
    updateHeader();
    return;
  }
  await openChat(await fallbackChat());
}

// Какой чат открыть: сохранённый, иначе последний не в архиве, иначе — новый
async function fallbackChat(preferred = null) {
  if (preferred !== null && findChat(preferred)) return preferred;
  const chat = tree.chats.find((c) => !isArchived(c));
  if (chat) return chat.id;
  const created = await chatsApi.create(null);
  await loadTree();
  return created.id;
}

async function start() {
  await loadTree();
  let saved = null;
  try {
    const v = localStorage.getItem(CURRENT_KEY);
    saved = v === null ? null : Number(v);
  } catch {
    // нет хранилища
  }
  await openChat(await fallbackChat(saved));
}

async function send() {
  const text = input.value.trim();
  if (!text || streamingId || currentChatId === null) return;

  try {
    const chatId = currentChatId;
    const { userMessage, assistantMessage } = await chatApi.send(chatId, text);
    if (chatId !== currentChatId) return; // пока отправляли, переключились — ответ увидим, вернувшись
    input.value = '';
    messagesEl.append(renderMessage(userMessage), renderMessage(assistantMessage));
    streamingId = assistantMessage.id;
    rawText.set(streamingId, '');
    setBusy(true);
    scrollToBottom();
  } catch (err) {
    console.error(err);
  }
}

btnSend.addEventListener('click', () => {
  if (streamingId) chatApi.stop(currentChatId);
  else send();
});

// Enter — отправить, Shift+Enter — новая строка
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    send();
  }
});

input.addEventListener('input', updateSendButton);

chatApi.onDelta(({ chatId, messageId, content, reasoning }) => {
  if (chatId !== currentChatId) return;
  const node = findMessage(messageId);
  if (!node) return;

  const stick = isAtBottom();
  if (reasoning) {
    const details = node.querySelector('.message-reasoning');
    details.hidden = false;
    details.querySelector('.message-reasoning-text').append(reasoning);
  }
  if (content) {
    rawText.set(messageId, (rawText.get(messageId) ?? '') + content);
    scheduleRender(messageId);
  }
  if (stick) scrollToBottom();
  else updateScrollDown();
});

chatApi.onStep(({ chatId, messageId, step }) => {
  if (chatId !== currentChatId) return;
  const node = findMessage(messageId);
  if (!node) return;
  const stick = isAtBottom();
  upsertStep(node, step);
  if (stick) scrollToBottom();
  else updateScrollDown();
});

chatApi.onDone(({ chatId, messageId, status, error, stats }) => {
  if (chatId !== currentChatId) return;
  const node = findMessage(messageId);
  if (node) {
    setStatus(node, status, error);
    if (stats) setStats(node, stats);
  }
  // дорисовать хвост ответа и подсветить все блоки кода
  if (rawText.has(messageId)) {
    dirty.add(messageId);
    flushRender(true);
  }
  rawText.delete(messageId);
  if (messageId === streamingId) {
    streamingId = null;
    setBusy(false);
  }
});

updateSendButton();
start();
