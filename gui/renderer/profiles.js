// ---------- Персонализация → Профили ----------
// Профиль — полная заготовка настроек: общие (модель, распознавание картинок, рассуждения, профиль песочницы),
// части системного промпта, инструменты. Сверху — выбор профиля, имя нового и «Клонировать» (новый профиль на
// основе выбранного). Базовый — файлы storage/*.json, только для чтения. Правки держатся в памяти страницы до
// «Сохранить»; main записывает в storage/profiles/<имя>/ только отличия от базового.

const profilesApi = window.api.profiles;
const profilesView = document.getElementById('profiles-view');
const profilesForm = document.getElementById('profiles-form');

const PROFILE_TABS = [['general', 'Общие настройки'], ['prompts', 'Части системных промптов'], ['tools', 'Инструменты']];

/** {slug, readonly, list, data, base, meta} — data правится на месте */
let prof = null;
let profTab = 'general';
/** развёрнутые карточки инструментов (по индексу в списке) */
let openTools = new Set();
let profDirty = false;

function pnode(tag, className, text) {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text !== undefined && text !== null) n.textContent = text;
  return n;
}

const cleanError = (err) => String(err?.message ?? err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

async function openProfiles(slug = prof?.slug ?? 'base') {
  closeMenu();
  try {
    prof = await profilesApi.get(slug);
  } catch (err) {
    showNotice(`Профили: ${cleanError(err)}`);
    return;
  }
  openTools = new Set();
  profDirty = false;
  chatView.hidden = true;
  settingsView.hidden = true;
  profilesView.hidden = false;
  renderProfiles();
}

function renderProfiles(message = null, ok = false) {
  const { data, base, readonly } = prof;
  const head = pnode('div', 'profiles-head');

  // выбор профиля, имя нового, «Клонировать», «Удалить»
  const pick = pnode('select', 'settings-input profiles-select');
  pick.setAttribute('aria-label', 'Профиль');
  for (const p of prof.list) {
    const o = pnode('option', null, p.title);
    o.value = p.slug;
    pick.append(o);
  }
  pick.value = prof.slug;
  pick.addEventListener('change', () => openProfiles(pick.value));
  const slugInput = pnode('input', 'settings-input profiles-slug');
  slugInput.placeholder = 'имя нового профиля (латиница, - _)';
  slugInput.setAttribute('aria-label', 'Имя нового профиля');
  slugInput.spellcheck = false;
  const cloneBtn = pnode('button', 'btn', 'Клонировать');
  cloneBtn.type = 'button';
  cloneBtn.title = 'Новый профиль на основе выбранного';
  cloneBtn.addEventListener('click', async () => {
    try {
      prof = await profilesApi.clone(prof.slug, slugInput.value.trim());
      openTools = new Set();
      profDirty = false;
      renderProfiles(`Профиль «${prof.slug}» создан`, true);
    } catch (err) {
      renderProfiles(cleanError(err));
    }
  });
  head.append(pick, slugInput, cloneBtn);
  if (!readonly) {
    const del = pnode('button', 'btn btn-danger', 'Удалить профиль');
    del.type = 'button';
    del.addEventListener('click', async () => {
      if (del.dataset.confirm !== '1') {
        del.dataset.confirm = '1';
        del.textContent = `Точно удалить «${prof.slug}»?`;
        return;
      }
      try {
        prof = await profilesApi.remove(prof.slug);
        renderProfiles('Профиль удалён', true);
      } catch (err) {
        renderProfiles(cleanError(err));
      }
    });
    head.append(del);
  }

  const note = pnode('p', 'settings-note', readonly
    ? 'Базовый профиль собран из storage/config.json, llm.json, docker.json, tool.json и встроенных промптов — здесь только просмотр. Чтобы изменить, склонируйте его под своим именем.'
    : `Хранится в storage/profiles/${prof.slug}/ — только отличия от базового (файлы тех же имён). Пометка «своё» — значение отличается от базового.`);

  // вкладки
  const tabs = pnode('div', 'tabs');
  tabs.setAttribute('role', 'tablist');
  for (const [key, title] of PROFILE_TABS) {
    const t = pnode('button', `tab${key === profTab ? ' active' : ''}`, title);
    t.type = 'button';
    t.setAttribute('role', 'tab');
    t.setAttribute('aria-selected', String(key === profTab));
    t.addEventListener('click', () => {
      profTab = key;
      renderProfiles();
    });
    tabs.append(t);
  }

  const body = pnode('div', `profiles-body${readonly ? ' readonly' : ''}`);
  if (profTab === 'general') body.append(...generalTab(data, base));
  else if (profTab === 'prompts') body.append(...promptsTab(data, base));
  else body.append(...toolsTab(data, base));
  // базовый — только просмотр: поля недоступны, а развернуть инструмент можно
  if (readonly) {
    for (const e of body.querySelectorAll('input, select, textarea, button:not(.tool-toggle)')) e.disabled = true;
  }

  const status = pnode('div', `settings-error${ok ? ' ok' : ''}`);
  status.textContent = message ?? (profDirty ? 'Есть несохранённые изменения' : '');
  status.hidden = status.textContent === '';
  const actions = pnode('div', 'settings-actions');
  actions.append(status);
  if (!readonly) {
    const cancel = pnode('button', 'btn', 'Отменить изменения');
    cancel.type = 'button';
    cancel.addEventListener('click', () => openProfiles(prof.slug));
    const save = pnode('button', 'btn btn-primary', 'Сохранить');
    save.type = 'button';
    save.addEventListener('click', async () => {
      save.disabled = true;
      try {
        const keep = openTools;
        prof = await profilesApi.save(prof.slug, prof.data);
        openTools = keep;
        profDirty = false;
        renderProfiles('Сохранено', true);
      } catch (err) {
        renderProfiles(cleanError(err));
      }
    });
    actions.append(cancel, save);
  }

  const scroll = profilesForm.closest('.settings-scroll');
  const top = scroll.scrollTop;
  profilesForm.replaceChildren(pnode('h1', 'settings-title', 'Профили'), head, note, tabs, body, actions);
  autosizeAll(profilesForm);
  scroll.scrollTop = top;
}

function changed() {
  profDirty = true;
  const s = profilesForm.querySelector('.settings-actions .settings-error');
  if (s) {
    s.textContent = 'Есть несохранённые изменения';
    s.classList.remove('ok');
    s.hidden = false;
  }
}

// поле с пометкой «своё / как в базовом» и «Сбросить» (к базовому)
function pfield(label, control, own, reset, hint = '') {
  const box = pnode('div', 'settings-field');
  const headRow = pnode('div', 'settings-label');
  headRow.append(pnode('span', null, label), pnode('span', `settings-badge${own ? ' own' : ''}`, own ? 'своё' : 'как в базовом'));
  if (own && reset && !prof.readonly) {
    const b = pnode('button', 'link-btn', 'Сбросить');
    b.type = 'button';
    b.addEventListener('click', () => {
      reset();
      changed();
      renderProfiles();
    });
    headRow.append(b);
  }
  box.append(headRow, control);
  if (hint) box.append(pnode('div', 'settings-hint', hint));
  return box;
}

function pselect(options, value, onChange) {
  const el = pnode('select', 'settings-input');
  for (const [v, text] of options) {
    const o = pnode('option', null, text);
    o.value = v;
    el.append(o);
  }
  el.value = value;
  el.addEventListener('change', () => {
    onChange(el.value);
    changed();
  });
  return el;
}

// значение ключа config.json: '' / отсутствует — «по умолчанию»
function setConfig(data, key, value) {
  if (value === '' || value === null) delete data.config[key];
  else data.config[key] = value;
}

const sameJson = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

// ---------- Общие настройки ----------

function generalTab(data, base) {
  const models = Object.entries(data.llm.models ?? {});
  const selected = data.config.model && data.llm.models?.[data.config.model] ? data.config.model : models[0]?.[0];
  const model = pselect(models.map(([n, m]) => [n, m.description ? `${n} — ${m.description}` : n]), selected, (v) => {
    data.config.model = v;
  });

  const visionModels = models.filter(([, m]) => m.vision === true);
  const vision = pselect([['', 'Модель чата'], ...visionModels.map(([n]) => [n, n])], data.config.vision_model ?? '', (v) => setConfig(data, 'vision_model', v));

  const own = data.llm.models?.[selected]?.reasoning_effort;
  const reasoning = pselect([['', `Как у модели${own ? `: ${reasoningTitle(own)}` : ''}`], ...prof.meta.reasoning.map((l) => [l, reasoningTitle(l)])],
    data.config.reasoning ?? '', (v) => setConfig(data, 'reasoning', v));

  const boxes = Object.entries(data.docker.profiles ?? {});
  const sandbox = pselect(boxes.map(([n, p]) => [n, p.description ? `${n} — ${p.description}` : n]), data.docker.default_profile ?? boxes[0]?.[0] ?? '', (v) => {
    data.docker.default_profile = v;
  });

  return [
    pfield('Модель', model, !sameJson(data.config.model, base.config.model), () => setConfig(data, 'model', base.config.model ?? ''), 'Из llm.json профиля'),
    pfield('Распознавание картинок', vision, !sameJson(data.config.vision_model, base.config.vision_model),
      () => setConfig(data, 'vision_model', base.config.vision_model ?? ''), 'Модель с vision: true; по умолчанию — модель чата'),
    pfield('Рассуждения', reasoning, !sameJson(data.config.reasoning, base.config.reasoning),
      () => setConfig(data, 'reasoning', base.config.reasoning ?? ''), 'Уровень reasoning_effort; по умолчанию — как у модели в llm.json'),
    pfield('Профиль песочницы', sandbox, !sameJson(data.docker.default_profile, base.docker.default_profile), () => {
      data.docker.default_profile = base.docker.default_profile;
    }, 'Из docker.json: с ним запускается sandbox_start, если модель не указала другой'),
  ];
}

// ---------- Части системных промптов (все развёрнуты) ----------

function ptextarea(value, rows, onInput) {
  const area = pnode('textarea', 'settings-input settings-prompt');
  area.rows = rows;
  area.value = value;
  area.addEventListener('input', () => {
    onInput(area.value);
    changed();
  });
  return area;
}

function promptsTab(data, base) {
  const out = [pfield('Главный системный промпт', ptextarea(data.prompts.prompt, 4, (v) => { data.prompts.prompt = v; }),
    data.prompts.prompt !== base.prompts.prompt, () => { data.prompts.prompt = base.prompts.prompt; }, 'Начало системного промпта')];
  for (const part of prof.meta.parts) {
    const text = data.prompts.parts[part.key] ?? base.prompts.parts[part.key];
    const rows = Math.min(12, Math.max(3, Math.ceil(text.length / 100)));
    out.push(pfield(part.title, ptextarea(text, rows, (v) => { data.prompts.parts[part.key] = v; }),
      text !== base.prompts.parts[part.key], () => { data.prompts.parts[part.key] = base.prompts.parts[part.key]; },
      `Когда добавляется: ${part.where}`));
  }
  return out;
}

// ---------- Инструменты ----------

function toolsTab(data, base) {
  const baseByName = Object.fromEntries(base.tools.map((t) => [t.name, t]));
  const list = pnode('div', 'tool-list');
  data.tools.forEach((tool, i) => list.append(toolCard(data, tool, i, baseByName[tool.name])));
  const add = pnode('button', 'btn', '+ Новый инструмент');
  add.type = 'button';
  add.addEventListener('click', () => {
    let n = 1;
    while (data.tools.some((t) => t.name === `new_tool_${n}`)) n++;
    data.tools.push({
      name: `new_tool_${n}`, description: '', brief: '"{path}"', disabled: 0,
      command: ['cat', '{path}'], params: { path: { type: 'path', description: 'Файл от корня проекта', required: true } },
    });
    openTools.add(data.tools.length - 1);
    changed();
    renderProfiles();
  });
  return [pnode('p', 'settings-hint', 'Галочка — инструмент включён. Развернуть — подпись, краткая запись, команда или обработчик, параметры. Новые инструменты — команды из allowed_commands (config.json) или встроенные обработчики.'), list, add];
}

function toolCard(data, tool, i, baseTool) {
  const card = pnode('div', `tool-card${openTools.has(i) ? ' open' : ''}`);
  const state = !baseTool ? 'новый' : sameJson(tool, baseTool) ? null : 'своё';
  const row = pnode('div', 'tool-row');
  const on = pnode('input');
  on.type = 'checkbox';
  on.checked = !tool.disabled;
  on.title = 'Включён';
  on.setAttribute('aria-label', `Включить ${tool.name}`);
  on.addEventListener('change', () => {
    tool.disabled = on.checked ? 0 : 1;
    changed();
  });
  const name = pnode('span', 'tool-name', tool.label ? `${tool.label} · ${tool.name}` : tool.name);
  const desc = pnode('textarea', 'settings-input tool-desc');
  desc.rows = 2;
  desc.value = tool.description ?? '';
  desc.placeholder = 'Описание — по нему модель выбирает инструмент';
  desc.setAttribute('aria-label', `Описание ${tool.name}`);
  desc.addEventListener('input', () => {
    tool.description = desc.value;
    changed();
  });
  const toggle = pnode('button', 'icon-btn icon-btn-sm tool-toggle', openTools.has(i) ? '▾' : '▸');
  toggle.type = 'button';
  toggle.title = openTools.has(i) ? 'Свернуть' : 'Развернуть';
  toggle.addEventListener('click', () => {
    if (openTools.has(i)) openTools.delete(i);
    else openTools.add(i);
    renderProfiles();
  });
  const top = pnode('div', 'tool-top');
  top.append(on, name);
  if (state) top.append(pnode('span', 'settings-badge own', state));
  top.append(toggle);
  row.append(top, desc);
  card.append(row);
  if (openTools.has(i)) card.append(toolDetails(data, tool, i));
  return card;
}

function pinput(value, placeholder, onInput, cls = '') {
  const el = pnode('input', `settings-input ${cls}`.trim());
  el.value = value ?? '';
  el.placeholder = placeholder;
  el.spellcheck = false;
  el.addEventListener('input', () => {
    onInput(el.value);
    changed();
  });
  return el;
}

function labeled(label, control) {
  const box = pnode('label', 'tool-field');
  box.append(pnode('span', 'tool-field-label', label), control);
  return box;
}

function toolDetails(data, tool, i) {
  const box = pnode('div', 'tool-details');
  const grid = pnode('div', 'tool-grid');
  grid.append(
    labeled('Имя', pinput(tool.name, 'латиница, _', (v) => { tool.name = v; })),
    labeled('Подпись в окне', pinput(tool.label, 'по-русски', (v) => { if (v) tool.label = v; else delete tool.label; })),
    labeled('Краткая запись', pinput(tool.brief, '"{param}"[ в "{path}"]', (v) => { if (v) tool.brief = v; else delete tool.brief; })),
    labeled('Лимит вывода, симв.', pinput(tool.max_output_chars ?? '', 'по умолчанию 8000', (v) => {
      if (v.trim() === '') delete tool.max_output_chars;
      else tool.max_output_chars = Number(v);
    })),
  );

  // что выполняется: команда (по аргументу в строке) или встроенный обработчик
  const kind = pselect([['command', 'Команда'], ['handler', 'Встроенный обработчик']], tool.handler !== undefined ? 'handler' : 'command', (v) => {
    if (v === 'handler') {
      delete tool.command;
      tool.handler = prof.meta.handlers[0];
    } else {
      delete tool.handler;
      tool.command = ['cat', '{path}'];
    }
    renderProfiles();
  });
  let run;
  if (tool.handler !== undefined) {
    run = pselect(prof.meta.handlers.map((h) => [h, h]), tool.handler, (v) => { tool.handler = v; });
  } else {
    run = pnode('textarea', 'settings-input tool-command');
    run.rows = Math.min(8, Math.max(2, (tool.command ?? []).length));
    run.value = (tool.command ?? []).join('\n');
    run.spellcheck = false;
    run.placeholder = 'программа\nаргумент\n{параметр}';
    run.addEventListener('input', () => {
      tool.command = run.value.split('\n').map((s) => s.trim()).filter((s) => s !== '');
      changed();
    });
  }
  box.append(grid, labeled('Выполняет', kind), labeled(tool.handler !== undefined ? 'Обработчик' : 'Команда — по аргументу в строке, {параметр} — подстановка', run));

  // параметры
  box.append(pnode('div', 'tool-field-label tool-params-title', 'Параметры'));
  const table = pnode('div', 'tool-params');
  const params = Object.entries(tool.params ?? {});
  const rebuild = (entries) => {
    tool.params = Object.fromEntries(entries);
    changed();
  };
  params.forEach(([pname, p], j) => {
    const r = pnode('div', 'tool-param');
    const nameIn = pinput(pname, 'имя', () => {}, 'tool-param-name');
    nameIn.addEventListener('change', () => {
      const next = params.map(([k, v], x) => (x === j ? [nameIn.value.trim(), v] : [k, v]));
      rebuild(next);
      renderProfiles();
    });
    const type = pselect(prof.meta.types.map((t) => [t, t]), p.type ?? 'string', (v) => { p.type = v; });
    type.classList.add('tool-param-type');
    const pdesc = pinput(p.description, 'описание для модели', (v) => { p.description = v; }, 'tool-param-desc');
    const req = pnode('label', 'tool-param-req');
    const cb = pnode('input');
    cb.type = 'checkbox';
    cb.checked = p.required === true;
    cb.addEventListener('change', () => {
      if (cb.checked) p.required = true;
      else delete p.required;
      changed();
    });
    req.append(cb, ' обяз.');
    const def = pinput(p.default ?? '', 'по умолчанию', (v) => {
      if (v === '') delete p.default;
      else p.default = p.type === 'integer' && /^-?\d+$/.test(v) ? Number(v) : v;
    }, 'tool-param-def');
    const del = pnode('button', 'icon-btn icon-btn-sm', '×');
    del.type = 'button';
    del.title = 'Удалить параметр';
    del.addEventListener('click', () => {
      rebuild(params.filter((_, x) => x !== j));
      renderProfiles();
    });
    r.append(nameIn, type, pdesc, req, def, del);
    table.append(r);
  });
  const addParam = pnode('button', 'link-btn', '+ параметр');
  addParam.type = 'button';
  addParam.addEventListener('click', () => {
    let n = 1;
    while (Object.hasOwn(tool.params ?? {}, `param${n}`)) n++;
    rebuild([...params, [`param${n}`, { type: 'string', description: '' }]]);
    renderProfiles();
  });

  const remove = pnode('button', 'btn btn-danger tool-remove', 'Удалить инструмент');
  remove.type = 'button';
  remove.addEventListener('click', () => {
    data.tools.splice(i, 1);
    openTools = new Set([...openTools].filter((x) => x !== i).map((x) => (x > i ? x - 1 : x)));
    changed();
    renderProfiles();
  });
  box.append(table, addParam, remove);
  return box;
}

document.getElementById('btn-profiles').addEventListener('click', () => openProfiles());
document.getElementById('profiles-back').addEventListener('click', showChatView);
