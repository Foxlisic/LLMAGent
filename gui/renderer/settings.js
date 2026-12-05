// ---------- Свойства проекта, папки, чата ----------
// Отдельная страница вместо ленты чата. Одинаковые поля на всех уровнях: рабочий каталог, модель, профиль
// песочницы, главный системный промпт, инструменты. Значения — действующие (своё или по умолчанию); у своего —
// пометка и «Сбросить». Сохраняются только отличия от настроек по умолчанию (это делает main).
// Наследование — при создании: папка получает копию свойств проекта, чат — папки (или проекта).

const settingsApi = window.api.settings;
const chatView = document.querySelector('.chat');
const settingsView = document.getElementById('settings-view');
const settingsForm = document.getElementById('settings-form');

const KIND_TITLE = { project: 'Свойства проекта', folder: 'Свойства папки', chat: 'Свойства чата' };
const KIND_NOTE = {
  project: 'Новые папки и чаты проекта получают копию этих свойств. Уже созданные папки и чаты не меняются.',
  folder: 'Новые чаты папки получают копию этих свойств. Уже созданные чаты не меняются.',
  chat: 'Действуют со следующего вопроса (переписка сохраняется). Если чат сейчас отвечает — после ответа.',
};

let settingsOpen = null; // {kind, id}

// Уровни рассуждений (reasoning_effort) по-русски
const REASONING_TITLE = {
  none: 'без рассуждений', minimal: 'минимальный', low: 'низкий', medium: 'средний', high: 'высокий', xhigh: 'очень высокий',
};

function reasoningTitle(level) {
  return level === null || level === undefined ? 'решает сервер' : `${REASONING_TITLE[level] ?? level} (${level})`;
}

// «Как у модели (high)» — уровень модели из llm.json
function modelReasoning(options, model) {
  return options.models.find((m) => m.name === model)?.reasoning ?? null;
}

function showChatView() {
  settingsOpen = null;
  settingsView.hidden = true;
  document.getElementById('profiles-view').hidden = true;
  chatView.hidden = false;
}

function field(labelText, control, { own = false, hint = '', reset = null } = {}) {
  const box = node('div', 'settings-field');
  const head = node('div', 'settings-label');
  head.append(node('span', null, labelText));
  head.append(node('span', `settings-badge${own ? ' own' : ''}`, own ? 'своё' : 'по умолчанию'));
  if (own && reset) {
    const b = node('button', 'link-btn', 'Сбросить');
    b.type = 'button';
    b.addEventListener('click', reset);
    head.append(b);
  }
  box.append(head, control);
  if (hint) box.append(node('div', 'settings-hint', hint));
  return box;
}

function select(options, value) {
  const el = node('select', 'settings-input');
  for (const o of options) {
    const opt = node('option', null, o.description ? `${o.name} — ${o.description}` : o.name);
    opt.value = o.name;
    el.append(opt);
  }
  el.value = value;
  return el;
}

async function openSettings(kind, id) {
  closeMenu();
  let s;
  try {
    s = await settingsApi.get(kind, id);
  } catch (err) {
    console.error(err);
    return;
  }
  settingsOpen = { kind, id };
  chatView.hidden = true;
  document.getElementById('profiles-view').hidden = true;
  settingsView.hidden = false;
  renderSettings(s);
}

function renderSettings(s) {
  const own = new Set(s.own);
  const v = s.values;
  const d = s.defaults;
  const ownParts = new Set(s.ownPrompts ?? []);
  const rerender = (values, ownNow, ownPartsNow = [...ownParts]) => renderSettings({ ...s, values, own: ownNow, ownPrompts: ownPartsNow });
  const resetField = (name) => () => {
    const values = { ...collect(), [name]: d[name] };
    rerender(values, [...own].filter((n) => n !== name));
  };

  const title = node('h1', 'settings-title', `${KIND_TITLE[s.kind]} «${s.title}»`);
  const note = node('p', 'settings-note', KIND_NOTE[s.kind]);

  // Рабочий каталог
  const rootInput = node('input', 'settings-input');
  rootInput.name = 'root';
  rootInput.value = v.root;
  rootInput.spellcheck = false;
  const pick = node('button', 'btn', 'Выбрать…');
  pick.type = 'button';
  pick.addEventListener('click', async () => {
    const dir = await settingsApi.pickDir(rootInput.value);
    if (dir) rootInput.value = dir;
  });
  const rootRow = node('div', 'settings-row');
  rootRow.append(rootInput, pick);

  // Модель, профиль песочницы
  const model = select(s.options.models, v.model);
  model.name = 'model';

  // Рассуждения: пусто — как у модели
  const reasoning = node('select', 'settings-input');
  reasoning.name = 'reasoning';
  const asModel = node('option');
  asModel.value = '';
  const fillAsModel = () => { asModel.textContent = `Как у модели: ${reasoningTitle(modelReasoning(s.options, model.value))}`; };
  fillAsModel();
  reasoning.append(asModel);
  for (const level of s.options.reasoning) {
    const opt = node('option', null, reasoningTitle(level));
    opt.value = level;
    reasoning.append(opt);
  }
  reasoning.value = v.reasoning ?? '';
  model.addEventListener('change', fillAsModel);

  // Кто распознаёт картинки: модель чата или своя (только модели с vision: true в llm.json)
  const sees = (name) => s.options.models.find((m) => m.name === name)?.vision ?? false;
  const vision = node('select', 'settings-input');
  vision.name = 'vision_model';
  const asChat = node('option');
  asChat.value = '';
  const fillAsChat = () => {
    asChat.textContent = `Модель чата (${model.value}${sees(model.value) ? '' : ' — не понимает картинки'})`;
  };
  fillAsChat();
  vision.append(asChat);
  for (const m of s.options.models.filter((x) => x.vision)) {
    const opt = node('option', null, m.description ? `${m.name} — ${m.description}` : m.name);
    opt.value = m.name;
    vision.append(opt);
  }
  vision.value = v.vision_model ?? '';
  model.addEventListener('change', fillAsChat);
  const profile = s.options.profiles.length > 0 ? select(s.options.profiles, v.docker_profile) : null;
  if (profile) profile.name = 'docker_profile';

  // Промпт
  const prompt = node('textarea', 'settings-input settings-prompt');
  prompt.name = 'prompt';
  prompt.rows = 6;
  prompt.value = v.prompt;

  // Остальные части системного промпта и промпт сжатия — свёрнутыми блоками (свои — раскрыты)
  const parts = node('div', 'settings-parts');
  for (const part of s.options.prompts) {
    const box = node('details', 'settings-part');
    box.open = ownParts.has(part.key);
    const sum = node('summary', 'settings-label');
    sum.append(node('span', null, part.title));
    sum.append(node('span', `settings-badge${ownParts.has(part.key) ? ' own' : ''}`, ownParts.has(part.key) ? 'своё' : 'по умолчанию'));
    if (ownParts.has(part.key)) {
      const b = node('button', 'link-btn', 'Сбросить');
      b.type = 'button';
      b.addEventListener('click', (e) => {
        e.preventDefault();
        const values = collect();
        values.prompts[part.key] = d.prompts[part.key];
        rerender(values, [...own], [...ownParts].filter((k) => k !== part.key));
      });
      sum.append(b);
    }
    const area = node('textarea', 'settings-input settings-prompt');
    area.dataset.part = part.key;
    area.rows = Math.min(10, Math.max(3, Math.ceil(v.prompts[part.key].length / 110)));
    area.value = v.prompts[part.key];
    box.append(sum, area, node('div', 'settings-hint', `Когда добавляется: ${part.where}. Пусто — встроенный текст`));
    parts.append(box);
  }

  // Инструменты: включены все, кроме tools_off
  const off = new Set(v.tools_off);
  const tools = node('div', 'settings-tools');
  for (const t of s.options.tools) {
    const row = node('label', 'settings-tool');
    row.title = t.description;
    const cb = node('input');
    cb.type = 'checkbox';
    cb.name = 'tool';
    cb.value = t.name;
    cb.checked = !off.has(t.name);
    row.append(cb, node('span', 'settings-tool-label', t.label), node('span', 'settings-tool-name', t.name));
    tools.append(row);
  }
  const toolButtons = node('div', 'settings-row');
  for (const [text, on] of [['Включить все', true], ['Выключить все', false]]) {
    const b = node('button', 'link-btn', text);
    b.type = 'button';
    b.addEventListener('click', () => {
      for (const cb of tools.querySelectorAll('input[type=checkbox]')) cb.checked = on;
    });
    toolButtons.append(b);
  }
  const toolsBox = node('div');
  toolsBox.append(toolButtons, tools);

  const error = node('div', 'settings-error');
  error.hidden = true;
  const save = node('button', 'btn btn-primary', 'Сохранить');
  save.type = 'submit';
  const cancel = node('button', 'btn', 'Отмена');
  cancel.type = 'button';
  cancel.addEventListener('click', showChatView);
  const actions = node('div', 'settings-actions');
  actions.append(error, cancel, save);

  settingsForm.replaceChildren(
    title, note, profileRow(s),
    field('Рабочий каталог', rootRow, { own: own.has('root'), reset: resetField('root'), hint: `Корень проекта для инструментов и памяти. По умолчанию: ${d.root}` }),
    field('Модель', model, { own: own.has('model'), reset: resetField('model'), hint: 'Из storage/llm.json' }),
    field('Распознавание картинок', vision, { own: own.has('vision_model'), reset: resetField('vision_model'), hint: 'Модель, которая описывает присланные картинки (vision: true в llm.json). Описание идёт агенту вместе с картинкой, а в дальнейшем диалоге — вместо неё' }),
    field('Рассуждения', reasoning, { own: own.has('reasoning'), reset: resetField('reasoning'), hint: 'Уровень рассуждений (reasoning_effort): меньше — быстрее ответ, больше — тщательнее. По умолчанию — как у модели в llm.json' }),
    ...(profile ? [field('Профиль песочницы', profile, { own: own.has('docker_profile'), reset: resetField('docker_profile'), hint: 'Из storage/docker.json — с ним запускается sandbox_start, если модель не указала другой' })] : []),
    field('Главный системный промпт', prompt, { own: own.has('prompt'), reset: resetField('prompt'), hint: 'Начало системного промпта. За ним агент добавляет части ниже (память проекта, правила инструментов). Пусто — по умолчанию' }),
    field('Части системного промпта', parts, { own: ownParts.size > 0, hint: 'Добавляются после главного промпта в этом порядке, каждая — когда включено то, к чему она относится' }),
    field('Инструменты', toolsBox, { own: own.has('tools_off'), reset: resetField('tools_off'), hint: 'По умолчанию включены все. Выключенные модель не видит' }),
    actions,
  );
  autosizeAll(settingsForm);
  settingsForm.onsubmit = async (e) => {
    e.preventDefault();
    save.disabled = true;
    try {
      const saved = await settingsApi.save(s.kind, s.id, collect());
      renderSettings(saved);
      const ok = settingsForm.querySelector('.settings-error');
      ok.textContent = 'Сохранено';
      ok.classList.add('ok');
      ok.hidden = false;
      updateModelName();
    } catch (err) {
      error.classList.remove('ok');
      error.textContent = String(err?.message ?? err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
      error.hidden = false;
      save.disabled = false;
    }
  };
}

// Профиль свойств: выбор и «Применить» (с подтверждением: своё стирается)
function profileRow(s) {
  const box = node('div', 'settings-field settings-profile');
  const head = node('div', 'settings-label');
  head.append(node('span', null, 'Профиль'));
  const row = node('div', 'settings-row');
  const pick = node('select', 'settings-input');
  pick.setAttribute('aria-label', 'Профиль');
  for (const p of s.profiles) {
    const opt = node('option', null, p.title);
    opt.value = p.slug;
    pick.append(opt);
  }
  pick.value = s.values.profile;
  const apply = node('button', 'btn', 'Применить');
  apply.type = 'button';
  const confirm = node('div', 'settings-confirm');
  confirm.hidden = true;
  apply.addEventListener('click', () => {
    const title = pick.options[pick.selectedIndex]?.textContent ?? pick.value;
    confirm.replaceChildren(
      node('span', null, `Применить профиль «${title}»? Все свойства ${KIND_OF[s.kind]} заменятся значениями профиля, своё (модель, промпты, инструменты, каталог…) сотрётся.`),
    );
    const yes = node('button', 'btn btn-primary btn-sm', 'Да, применить');
    yes.type = 'button';
    const no = node('button', 'btn btn-sm', 'Отмена');
    no.type = 'button';
    yes.addEventListener('click', async () => {
      try {
        const saved = await settingsApi.applyProfile(s.kind, s.id, pick.value);
        renderSettings(saved);
        updateModelName();
        const ok = settingsForm.querySelector('.settings-error');
        ok.textContent = `Профиль «${title}» применён`;
        ok.classList.add('ok');
        ok.hidden = false;
      } catch (err) {
        confirm.replaceChildren(node('span', 'settings-error', String(err?.message ?? err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')));
      }
    });
    no.addEventListener('click', () => { confirm.hidden = true; });
    confirm.append(yes, no);
    confirm.hidden = false;
    no.focus();
  });
  row.append(pick, apply);
  box.append(head, row, confirm);
  const hint = s.missingProfile
    ? `Профиля «${s.missingProfile}» больше нет — работают значения базового.`
    : 'Значения по умолчанию ниже — из профиля. Новые папки и чаты получают профиль вместе с остальными свойствами. Профили — в «Персонализации».';
  box.append(node('div', `settings-hint${s.missingProfile ? ' settings-warn' : ''}`, hint));
  return box;
}

const KIND_OF = { project: 'проекта', folder: 'папки', chat: 'чата' };

// Значения формы → объект свойств
function collect() {
  const f = settingsForm;
  return {
    root: f.querySelector('[name=root]').value,
    model: f.querySelector('[name=model]').value,
    reasoning: f.querySelector('[name=reasoning]').value || null,
    vision_model: f.querySelector('[name=vision_model]').value || null,
    docker_profile: f.querySelector('[name=docker_profile]')?.value ?? null,
    prompt: f.querySelector('[name=prompt]').value,
    prompts: Object.fromEntries([...f.querySelectorAll('textarea[data-part]')].map((a) => [a.dataset.part, a.value])),
    tools_off: [...f.querySelectorAll('input[name=tool]')].filter((cb) => !cb.checked).map((cb) => cb.value),
  };
}

document.getElementById('settings-back').addEventListener('click', showChatView);
