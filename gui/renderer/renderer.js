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
// События ответа, пришедшие раньше, чем send() получил его id (быстрый ход агента без модели успевает целиком):
// send() по такому id перечитывает историю
const orphans = new Set();

// Сырой Markdown ответов, которые сейчас приходят потоком: messageId -> текст.
// Перерисовка Markdown — не чаще раза в renderIntervalMs (gui_markdown_ms в storage/config.json, по умолчанию
// 200 мс = 5 раз в секунду), а не на каждый кусок: бережём CPU. 0 — на каждый кусок.
// Размышления и шаги агента дописываются сразу (это просто текст / карточки).
let renderIntervalMs = 200;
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

// Лента у низа (для кнопки «вниз»)
function isAtBottom() {
  return chatScroll.scrollHeight - chatScroll.scrollTop - chatScroll.clientHeight < 40;
}

// Следовать ли за новым текстом. Решает пользователь, а не геометрия на каждом куске: раньше «у низа» (< 40px)
// проверялось при каждом куске ответа, и ползунок, который тянут вверх, тут же возвращало вниз — прокрутка
// мышью по ползунку во время ответа не работала. Теперь: сдвинули ленту вверх (ползунок, колесо, клавиши) —
// следование выключено; дошли до самого низа или нажали «вниз» — включено.
let follow = true;
let lastScrollTop = 0;

function onScroll() {
  const top = chatScroll.scrollTop;
  const gap = chatScroll.scrollHeight - top - chatScroll.clientHeight;
  if (gap <= 2) follow = true; // у самого низа (в т.ч. когда текст стал короче и ленту прижало)
  else if (top < lastScrollTop) follow = false;
  lastScrollTop = top;
  updateScrollDown();
}

// Прокрутка — сразу, без анимации
function scrollToBottom() {
  follow = true;
  chatScroll.scrollTop = chatScroll.scrollHeight;
  lastScrollTop = chatScroll.scrollTop;
  updateScrollDown();
}

// После нового куска ответа: следуем — вниз, иначе только кнопка «вниз». Не чаще раза за кадр: куски
// размышлений идут по токену, и чтение высоты ленты на каждом заставляло браузер пересчитывать вёрстку всей
// ленты десятки раз в секунду — прокрутка и ползунок во время ответа подтормаживали.
let growFrame = 0;

function afterGrow() {
  if (growFrame !== 0) return;
  growFrame = requestAnimationFrame(() => {
    growFrame = 0;
    if (follow) scrollToBottom();
    else updateScrollDown();
  });
}

// «Вниз» — только если лента не помещается по высоте и мы не внизу
const btnScrollDown = document.getElementById('btn-scroll-down');

function updateScrollDown() {
  const overflow = chatScroll.scrollHeight > chatScroll.clientHeight + 1;
  btnScrollDown.hidden = !overflow || isAtBottom();
}

btnScrollDown.addEventListener('click', scrollToBottom);
chatScroll.addEventListener('scroll', onScroll, { passive: true });
new ResizeObserver(updateScrollDown).observe(chatScroll);

function renderMessage(m) {
  const node = el('article', `message message-${m.role}`);
  node.dataset.id = m.id;

  // У ответа сверху вниз: шаги агента (видны всегда), «Размышления», статистика, текст ответа
  if (m.role === 'assistant') {
    const steps = el('div', 'message-steps');
    for (const step of m.steps ?? []) steps.append(renderStep(step));
    steps.hidden = steps.childElementCount === 0;

    const reasoning = el('details', 'message-reasoning');
    reasoning.append(el('summary', null, 'Размышления'), el('div', 'message-reasoning-text', m.reasoning));
    reasoning.hidden = !m.reasoning;

    const meta = el('div', 'message-meta');
    meta.hidden = true;
    node.append(steps, reasoning, meta);
  }

  if (m.role === 'assistant') {
    const text = el('div', 'message-text markdown');
    // ответ из истории уже целиком: подсветка всех блоков кода сразу
    text.innerHTML = renderMarkdown(withImageLinks(m.content), { final: m.status !== 'streaming' });
    node.append(text, el('div', 'message-attachments'));
    answerImages.set(m.id, [...(m.images ?? [])]);
    placeImages(node);
  } else {
    if (m.images?.length) node.append(renderImages(m.images));
    if (m.content) {
      // вопрос — тоже Markdown (переводы строк — как набраны)
      const text = el('div', 'message-text markdown');
      text.innerHTML = renderMarkdown(m.content, { final: true, breaks: true });
      node.append(text);
    }
  }
  setStatus(node, m.status, m.error);
  if (m.stats) setStats(node, m.stats);
  if (m.actions?.length) setActions(node, m.actions);
  return node;
}

// ---------- Кнопки агента под ответом (Автоматизация) ----------
// Видны только у последнего сообщения; щелчок — это сообщение в чат (как будто его набрали и отправили)

function setActions(node, actions) {
  node.querySelector('.message-actions')?.remove();
  if (!actions?.length) return;
  const box = el('div', 'message-actions');
  for (const a of actions) {
    const b = el('button', 'btn', a.label);
    b.type = 'button';
    b.title = a.text;
    b.addEventListener('click', () => {
      if (!streamingId) send(a.text);
    });
    box.append(b);
  }
  // после статуса (ошибка, «остановлено») — внизу сообщения
  node.append(box);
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
  const meta = node.querySelector('.message-meta');
  if (!meta) return;
  meta.textContent = statsText(stats);
  meta.title = statsTitle(stats);
  meta.hidden = false;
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

// Перерисовать Markdown изменившихся ответов — не чаще раза в renderIntervalMs
function scheduleRender(messageId) {
  dirty.add(messageId);
  if (renderTimer !== null) return;
  const wait = Math.max(0, lastRender + renderIntervalMs - Date.now());
  renderTimer = setTimeout(() => flushRender(), wait);
}

// final — ответ закончен: подсветить и незакрытый блок кода в конце (если модель не закрыла ```)
function flushRender(final = false) {
  if (renderTimer !== null) clearTimeout(renderTimer);
  renderTimer = null;
  lastRender = Date.now();
  for (const id of dirty) {
    const node = findMessage(id);
    if (node) {
      node.querySelector('.message-text').innerHTML = renderMarkdown(withImageLinks(rawText.get(id)), { final });
      placeImages(node);
    }
  }
  dirty.clear();
  afterGrow();
}

function setBusy(busy) {
  btnSend.classList.toggle('busy', busy);
  const label = busy ? 'Остановить' : 'Отправить';
  btnSend.title = label;
  btnSend.setAttribute('aria-label', label);
  updateSendButton();
}

function updateSendButton() {
  btnSend.disabled = !streamingId && !input.value.trim() && !hasAttachments();
}

// ---------- Служебное сообщение над полем ввода ----------
// Пока — итог экспорта истории; само прячется через 15 с

let noticeTimer = null;

function showNotice(text, action = null, run = null) {
  const notice = document.getElementById('notice');
  document.getElementById('notice-text').textContent = text;
  const btn = document.getElementById('notice-btn');
  btn.hidden = action === null;
  btn.textContent = action ?? '';
  btn.onclick = run;
  notice.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { notice.hidden = true; }, 15000);
}

document.getElementById('notice-close').addEventListener('click', () => {
  document.getElementById('notice').hidden = true;
});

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

  showChatView();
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
  orphans.clear();

  messagesEl.replaceChildren(...data.messages.map(renderMessage));
  const live = data.messages.find((m) => m.status === 'streaming');
  streamingId = live?.id ?? null;
  if (live) rawText.set(live.id, live.content);
  setBusy(streamingId !== null);
  ctxPanel.open(chatId, data.messages.findLast((m) => m.stats)?.stats ?? null, streamingId !== null);
  updateHeader();
  markActive();
  scrollToBottom();
  input.focus();
}

// Хлебные крошки: «Папка / Чат» (в общей области — только чат); щелчок по названию — меню чата
// «Проект / Папка / Чат»; щелчок по проекту или папке — их свойства
function updateHeader() {
  const chat = findChat(currentChatId);
  const project = findProject(chat?.project_id ?? null);
  const folder = findFolder(chat?.folder_id ?? null);
  document.getElementById('crumb-title').textContent = chat?.title ?? '';
  for (const [id, sep, item] of [['crumb-project', 'crumb-sep-project', project], ['crumb-folder', 'crumb-sep', folder]]) {
    document.getElementById(id).textContent = item?.title ?? '';
    document.getElementById(id).hidden = !item;
    document.getElementById(sep).hidden = !item;
  }
  updateModelName();
}

// Кнопка под полем ввода: «модель · рассуждения» открытого чата (из его свойств). Щелчок — меню, как в Claude:
// выбрать модель и уровень рассуждений (сохраняются в свойства чата), «Все свойства чата…»
let modelSeq = 0;

function effectiveReasoning(s) {
  return s.values.reasoning ?? modelReasoning(s.options, s.values.model);
}

async function updateModelName() {
  const seq = ++modelSeq;
  const label = document.getElementById('model-name');
  if (currentChatId === null) return;
  try {
    const s = await window.api.settings.get('chat', currentChatId);
    const level = effectiveReasoning(s);
    if (seq !== modelSeq) return;
    label.textContent = level === null ? s.values.model : `${s.values.model} · ${level}`;
    showRoot(s);
  } catch {
    if (seq === modelSeq) {
      label.textContent = 'Модель';
      showRoot(null);
    }
  }
}

// ---------- Рабочая папка чата (справа в шапке) ----------
// Всегда на виду, чтобы новый чат не работал молча в чужом проекте. Щелчок — окно выбора папки, выбранная
// сохраняется в свойства чата (root); со следующего вопроса агент работает в ней

function showRoot(s) {
  const btn = document.getElementById('chat-root');
  if (!s) {
    btn.hidden = true;
    return;
  }
  const root = s.values.root;
  const own = s.own.includes('root');
  // направление rtl — чтобы многоточие было слева; LRM по краям — чтобы слэши остались на месте
  document.getElementById('chat-root-path').textContent = `\u200E${root}\u200E`;
  btn.title = `Рабочая папка: ${root}${own ? '' : ' (унаследована)'}\nЩелчок — выбрать другую`;
  btn.dataset.root = root;
  btn.hidden = false;
}

async function pickRoot() {
  const chatId = currentChatId;
  if (chatId === null) return;
  try {
    const s = await window.api.settings.get('chat', chatId);
    const dir = await window.api.settings.pickDir(s.values.root);
    if (!dir || dir === s.values.root) return;
    await window.api.settings.save('chat', chatId, { ...s.values, root: dir });
  } catch (err) {
    console.error(err);
  }
  if (chatId === currentChatId) updateModelName();
}

document.getElementById('chat-root').addEventListener('click', pickRoot);

async function openModelMenu(anchor) {
  const chatId = currentChatId;
  if (chatId === null) return;
  let s;
  try {
    s = await window.api.settings.get('chat', chatId);
  } catch (err) {
    console.error(err);
    return;
  }
  const save = async (patch) => {
    try {
      await window.api.settings.save('chat', chatId, { ...s.values, ...patch });
    } catch (err) {
      console.error(err);
    }
    updateModelName();
  };
  const fromModel = modelReasoning(s.options, s.values.model);
  openMenu(anchor, [
    { header: 'Модель' },
    ...s.options.models.map((m) => ({
      label: m.name, hint: m.description, checked: m.name === s.values.model, run: () => save({ model: m.name }),
    })),
    { header: 'Рассуждения' },
    { label: `Как у модели: ${reasoningTitle(fromModel)}`, checked: s.values.reasoning === null, run: () => save({ reasoning: null }) },
    ...s.options.reasoning.map((level) => ({
      label: reasoningTitle(level), checked: s.values.reasoning === level, run: () => save({ reasoning: level }),
    })),
    { separator: true },
    { label: 'Все свойства чата…', run: () => openSettings('chat', chatId) },
  ]);
}

document.getElementById('btn-model').addEventListener('click', (e) => {
  e.stopPropagation();
  if (!menuEl.hidden) closeMenu();
  else openModelMenu(e.currentTarget);
});
document.getElementById('crumb-project').addEventListener('click', () => {
  const chat = findChat(currentChatId);
  if (chat?.project_id != null) openSettings('project', chat.project_id);
});
document.getElementById('crumb-folder').addEventListener('click', () => {
  const chat = findChat(currentChatId);
  if (chat?.folder_id != null) openSettings('folder', chat.folder_id);
});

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
  try {
    const ui = await window.api.uiSettings();
    if (Number.isFinite(ui?.markdown_ms) && ui.markdown_ms >= 0) renderIntervalMs = ui.markdown_ms;
  } catch (err) {
    console.error(err);
  }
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

// preset — текст кнопки агента: уходит он, поле ввода и картинки не трогаются
async function send(preset = null) {
  const text = preset ?? input.value.trim();
  const own = preset === null;
  if ((!text && !(own && hasAttachments())) || streamingId || currentChatId === null) return;

  try {
    const chatId = currentChatId;
    const images = own ? await attachmentData() : [];
    const { userMessage, assistantMessage } = await chatApi.send(chatId, text, images);
    if (own) clearAttachments();
    if (chatId !== currentChatId) return; // пока отправляли, переключились — ответ увидим, вернувшись
    if (own) {
      input.value = '';
      autosize(input);
    }
    if (orphans.has(assistantMessage.id)) {
      await openChat(chatId);
      return;
    }
    messagesEl.append(renderMessage(userMessage), renderMessage(assistantMessage));
    streamingId = assistantMessage.id;
    rawText.set(streamingId, '');
    setBusy(true);
    ctxPanel.started();
    scrollToBottom();
  } catch (err) {
    console.error(err);
    showAttachError(err);
  }
}

btnSend.addEventListener('click', () => {
  if (streamingId) chatApi.stop(currentChatId);
  else send(null);
});

// Enter — спросить «Отправить?» (чтобы недописанное не ушло случайно), ещё Enter — отправить, Esc — писать дальше;
// Ctrl+Enter или Shift+Enter — новая строка. Кнопка «Отправить» мышью — сразу, без вопроса.
const sendConfirm = document.getElementById('send-confirm');

function askSend() {
  if (!input.value.trim() && !hasAttachments()) return;
  sendConfirm.hidden = false;
  document.getElementById('send-confirm-yes').focus();
}

function hideSendConfirm(focus = true) {
  sendConfirm.hidden = true;
  if (focus) input.focus();
}

input.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || e.isComposing) return;
  if (e.ctrlKey || e.metaKey) {
    e.preventDefault();
    input.setRangeText('\n', input.selectionStart, input.selectionEnd, 'end');
    input.dispatchEvent(new Event('input'));
    return;
  }
  if (e.shiftKey) return; // новая строка как обычно
  e.preventDefault();
  if (streamingId) return;
  askSend();
});

document.getElementById('send-confirm-yes').addEventListener('click', () => {
  hideSendConfirm(false);
  send(null);
});
document.getElementById('send-confirm-no').addEventListener('click', () => hideSendConfirm());
sendConfirm.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    e.stopPropagation();
    hideSendConfirm();
  }
});

input.addEventListener('input', () => {
  updateSendButton();
  if (!sendConfirm.hidden) hideSendConfirm(false);
});
autosizeOn(input, 3); // до 3 исходных высот, дальше — прокрутка в поле

chatApi.onDelta(({ chatId, messageId, content, reasoning }) => {
  if (chatId !== currentChatId) return;
  ctxPanel.delta(content, reasoning);
  const node = findMessage(messageId);
  if (!node) {
    orphans.add(messageId);
    return;
  }
  if (reasoning) {
    const details = node.querySelector('.message-reasoning');
    details.hidden = false;
    // дописываем в один текстовый узел, а не новым узлом на каждый токен
    const box = details.querySelector('.message-reasoning-text');
    if (box.lastChild?.nodeType === Node.TEXT_NODE) box.lastChild.appendData(reasoning);
    else box.append(reasoning);
  }
  if (content) {
    rawText.set(messageId, (rawText.get(messageId) ?? '') + content);
    scheduleRender(messageId);
  }
  afterGrow();
});

chatApi.onStep(({ chatId, messageId, step }) => {
  if (chatId !== currentChatId) return;
  const node = findMessage(messageId);
  if (!node) {
    orphans.add(messageId);
    return;
  }
  upsertStep(node, step);
  afterGrow();
});

// Панель контекста: новая карта (перед каждым запросом к модели и после ответа)
chatApi.onContext(({ chatId, map }) => {
  if (chatId === currentChatId) ctxPanel.context(map);
});

chatApi.onDone(({ chatId, messageId, status, error, stats, actions }) => {
  if (chatId !== currentChatId) return;
  ctxPanel.done(stats);
  const node = findMessage(messageId);
  if (!node) orphans.add(messageId);
  if (node) {
    setStatus(node, status, error);
    if (stats) setStats(node, stats);
    setActions(node, actions);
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
