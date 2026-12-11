// ---------- Панель контекста ----------
// Справа от боковой панели: что модель увидит в следующем запросе — сверху вниз одной лентой, высота блока
// пропорциональна его токенам (вся высота — лимит контекста, где закрываются инструменты). Серый сверху —
// системный промпт и инструменты, зелёные — вопросы, светло-фиолетовые — вызовы инструментов (аргументы),
// тёмно-фиолетовые — результаты, жёлтые — ответы модели, серые штрихованные внизу — рассуждения и ответ,
// которые идут прямо сейчас. Под лентой — сколько занято по видам, время ответа, токены сеанса.
// Карта приходит из main (chat:context, перед каждым запросом к модели); куски ответа считаются здесь.
// Подключается после ui.js и до renderer.js; renderer.js зовёт ctxPanel.open/delta/started/done/context.

const ctxPanel = (() => {
  const panel = document.getElementById('ctx-panel');
  const bar = document.getElementById('ctx-bar');
  const stats = document.getElementById('ctx-stats');
  const pct = document.getElementById('ctx-pct');
  const toggle = document.getElementById('ctx-toggle');
  const OPEN_KEY = 'agentAsk.contextPanel';
  const LABEL_MIN_PX = 14; // подпись #N — только у блока не ниже этого
  const BLOCK_MIN_PX = 3;  // вопрос или вызов в десятки токенов всё равно виден; высоту добирают крупные блоки

  const KINDS = [
    ['system', 'Системный промпт'],
    ['summary', 'Сводки'],
    ['user', 'Вопросы'],
    ['call', 'Вызовы инструментов'],
    ['result', 'Результаты'],
    ['answer', 'Ответы модели'],
    ['reasoning', 'Рассуждения (идут)'],
    ['live', 'Ответ (идёт)'],
  ];

  /** @type {?object} */
  let map = null;
  let chatId = null;
  let live = { reasoning: 0, content: 0 };
  let lastStats = null;
  let busySince = null;
  let timer = null;
  let frame = 0;

  const fmt = (n) => Math.round(n).toLocaleString('ru-RU');
  const clock = (sec) => {
    const s = Math.max(0, Math.floor(sec));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };

  // Развёрнута ли панель — между запусками
  function setOpen(open) {
    panel.classList.toggle('collapsed', !open);
    toggle.setAttribute('aria-expanded', String(open));
    toggle.title = open ? 'Свернуть панель контекста' : 'Развернуть панель контекста';
    try {
      localStorage.setItem(OPEN_KEY, open ? '1' : '0');
    } catch {
      // нет хранилища — откроется свёрнутой
    }
    schedule();
  }
  toggle.addEventListener('click', () => setOpen(panel.classList.contains('collapsed')));
  try {
    setOpen(localStorage.getItem(OPEN_KEY) === '1');
  } catch {
    setOpen(false);
  }
  // высота ленты меняется с окном — подписи пересчитать
  new ResizeObserver(() => schedule()).observe(bar);

  function schedule() {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      render();
    });
  }

  // Блоки ленты: карта + то, что модель пишет сейчас (в историю это попадёт со следующей картой)
  function blocks() {
    const list = [...map.blocks];
    const cpt = map.chars_per_token || 3;
    if (live.reasoning > 0) list.push({ kind: 'reasoning', id: null, label: 'рассуждения (идут)', tokens: Math.ceil(live.reasoning / cpt) });
    if (live.content > 0) list.push({ kind: 'live', id: null, label: 'ответ (идёт)', tokens: Math.ceil(live.content / cpt) });
    return list;
  }

  function render() {
    if (map === null) {
      bar.replaceChildren(el('div', 'ctx-empty', 'Карта контекста появится с первым вопросом в этом сеансе'));
      pct.textContent = '';
      renderStats(null, 0);
      return;
    }
    const list = blocks();
    const total = list.reduce((n, b) => n + b.tokens, 0);
    const scale = Math.max(map.limit, total); // больше лимита — лента целиком, рамка красная
    const height = bar.clientHeight;
    const expanded = !panel.classList.contains('collapsed');
    const px = heights(list.map((b) => (b.tokens / scale) * height));

    const nodes = list.map((b, i) => {
      const node = el('div', `ctx-block ctx-${b.kind}${b.compacted ? ' ctx-compacted' : ''}`);
      node.style.height = height > 0 ? `${px[i]}px` : `${(b.tokens / scale) * 100}%`;
      node.title = `${b.label} — ~${fmt(b.tokens)} ток.`;
      if (expanded && px[i] >= LABEL_MIN_PX) node.append(el('span', 'ctx-label truncate', b.label));
      return node;
    });
    if (map.fold_at > 0) {
      const line = el('div', 'ctx-threshold');
      line.style.top = `${(map.fold_at * map.limit / scale) * 100}%`;
      line.title = `Порог сжатия: ${Math.round(map.fold_at * 100)}% лимита — дальше контекст освобождается до ${Math.round(map.fold_to * 100)}%`;
      if (expanded) line.append(el('span', 'ctx-threshold-label', `порог ${Math.round(map.fold_at * 100)}%`));
      nodes.push(line);
    }
    bar.classList.toggle('over', total > map.limit);
    bar.replaceChildren(...nodes);
    pct.textContent = `${Math.round((total / map.limit) * 100)}%`;
    renderStats(list, total);
  }

  // Высоты в пикселях: мелкие блоки — не ниже BLOCK_MIN_PX, крупные уменьшаются на столько же, чтобы конец
  // заполненной части (и порог) оставался на месте
  function heights(exact) {
    const grow = exact.reduce((n, h) => n + Math.max(0, BLOCK_MIN_PX - h), 0);
    const bigSum = exact.reduce((n, h) => n + (h >= BLOCK_MIN_PX ? h : 0), 0);
    const k = bigSum > grow ? (bigSum - grow) / bigSum : 1;
    return exact.map((h) => (h < BLOCK_MIN_PX ? BLOCK_MIN_PX : h * k));
  }

  function renderStats(list, total) {
    const rows = [];
    if (map !== null) {
      rows.push(el('div', 'ctx-line ctx-strong', `Занято ≈ ${fmt(total)} из ${fmt(map.limit)} ток. (${Math.round((total / map.limit) * 100)}%)`));
      const fold = map.fold_at > 0 ? ` · порог ${Math.round(map.fold_at * 100)}% → ${Math.round(map.fold_to * 100)}%` : ' · сжатие по порогу выключено';
      rows.push(el('div', 'ctx-line ctx-muted', `окно ${fmt(map.window)}${fold}`));
      const sums = new Map();
      for (const b of list) sums.set(b.kind, (sums.get(b.kind) ?? 0) + b.tokens);
      const legend = el('div', 'ctx-legend');
      for (const [kind, title] of KINDS) {
        if (!sums.has(kind)) continue;
        const row = el('div', 'ctx-legend-row');
        row.append(el('span', `ctx-swatch ctx-${kind}`), el('span', 'ctx-legend-name', title), el('span', 'ctx-legend-num', fmt(sums.get(kind))));
        legend.append(row);
      }
      rows.push(legend);
    }
    if (busySince !== null) {
      rows.push(el('div', 'ctx-line ctx-strong', `Ответ идёт: ${clock((Date.now() - busySince) / 1000)}`));
    }
    if (lastStats) {
      const s = lastStats;
      const parts = [`${s.seconds.toFixed(1)} с`];
      if (s.prompt_tokens !== null && s.completion_tokens !== null) parts.push(`${fmt(s.prompt_tokens)} → ${fmt(s.completion_tokens)} ток.`);
      if (s.tps !== null) parts.push(`${s.tps} ток/с`);
      rows.push(el('div', 'ctx-line', `Последний ответ: ${parts.join(' · ')}`));
    }
    if (map !== null && map.totals.requests > 0) {
      const t = map.totals;
      rows.push(el('div', 'ctx-line ctx-muted',
        `Сеанс: ${t.requests} запр. · ${fmt(t.prompt_tokens)} → ${fmt(t.completion_tokens)} ток.`
        + (t.seconds > 0 ? ` · модель работала ${clock(t.seconds)}` : '')));
    }
    stats.replaceChildren(...rows);
  }

  function setBusy(since) {
    busySince = since;
    if (timer !== null) clearInterval(timer);
    timer = since !== null ? setInterval(schedule, 1000) : null;
  }

  return {
    // открыли чат: его карта из main (null — сеанса ещё нет), статистика последнего ответа из истории
    async open(id, stats, streaming) {
      chatId = id;
      map = null;
      live = { reasoning: 0, content: 0 };
      lastStats = stats ?? null;
      setBusy(null);
      schedule();
      try {
        const r = await window.api.chat.context(id);
        if (chatId !== id) return;
        map = r?.map ?? null;
        setBusy(streaming ? (r?.busySince ?? Date.now()) : null);
      } catch (err) {
        console.error(err);
      }
      schedule();
    },
    // новая карта: то, что модель написала до этого, уже в ней (или отброшено — рассуждения)
    context(next) {
      map = next;
      live = { reasoning: 0, content: 0 };
      schedule();
    },
    delta(content, reasoning) {
      if (map === null) return;
      live.reasoning += reasoning ? [...reasoning].length : 0;
      live.content += content ? [...content].length : 0;
      schedule();
    },
    started() {
      setBusy(Date.now());
      schedule();
    },
    done(stats) {
      if (stats) lastStats = stats;
      live = { reasoning: 0, content: 0 };
      setBusy(null);
      schedule();
    },
  };

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }
})();
