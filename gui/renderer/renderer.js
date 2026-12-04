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
const CHAT_ID = 0;              // пока единственный чат

const chatScroll = document.getElementById('chat-scroll');
const messagesEl = document.getElementById('messages');
const input = document.getElementById('composer-input');
const btnSend = document.getElementById('btn-send');

let streamingId = null;         // id ответа, который сейчас генерируется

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

async function loadHistory() {
  const { messages } = await chatApi.history(CHAT_ID);
  messagesEl.replaceChildren(...messages.map(renderMessage));
  scrollToBottom();
}

async function send() {
  const text = input.value.trim();
  if (!text || streamingId) return;

  try {
    const { userMessage, assistantMessage } = await chatApi.send(CHAT_ID, text);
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
  if (streamingId) chatApi.stop(CHAT_ID);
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
  if (chatId !== CHAT_ID) return;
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
  if (chatId !== CHAT_ID) return;
  const node = findMessage(messageId);
  if (!node) return;
  const stick = isAtBottom();
  upsertStep(node, step);
  if (stick) scrollToBottom();
  else updateScrollDown();
});

chatApi.onDone(({ chatId, messageId, status, error, stats }) => {
  if (chatId !== CHAT_ID) return;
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

loadHistory();
updateSendButton();
input.focus();
