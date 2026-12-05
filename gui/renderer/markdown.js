// Markdown -> безопасный HTML (marked + DOMPurify + highlight.js из папки vendor)

(() => {
  const { marked, hljs } = window;
  const DOMPurify = window.DOMPurify;

  const escapeHtml = (s) => s
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

  marked.setOptions({
    gfm: true,      // таблицы, ~~зачёркивание~~, списки задач, автоссылки
    breaks: false,  // одиночный перевод строки — не <br> (как в обычном Markdown)
  });

  // Сырой HTML в ответе модели показываем как текст, а не интерпретируем
  // (так ведут себя большинство чатов; заодно HTML вообще не попадает в DOM)
  marked.use({
    renderer: {
      html: ({ text }) => escapeHtml(text),
    },
  });

  // ---------- Подсветка кода ----------
  // Язык — из ```lang, иначе определяется автоматически. Только у завершённого блока (пришла закрывающая
  // ```): пока блок печатается потоком, он без подсветки — не пересчитываем его при каждой перерисовке.
  // Результат кешируется: тот же блок при следующих перерисовках не подсвечивается заново.
  const HIGHLIGHT_CACHE = 200;
  const highlighted = new Map();
  let finalPass = false;   // ответ закончен — подсветить и незакрытый блок в конце

  const highlight = (text, lang) => {
    const key = `${lang}\u0000${text}`;
    let hit = highlighted.get(key);
    if (hit) return hit;
    const name = (lang || '').trim().split(/\s+/)[0].toLowerCase();
    const res = name && hljs.getLanguage(name)
      ? hljs.highlight(text, { language: name, ignoreIllegals: true })
      : hljs.highlightAuto(text);
    hit = { html: res.value, language: res.language || name };
    highlighted.set(key, hit);
    if (highlighted.size > HIGHLIGHT_CACHE) highlighted.delete(highlighted.keys().next().value);
    return hit;
  };

  // Закрыт ли блок: у ```-блока в конце raw — закрывающая ``` (или ~~~); блок с отступом — всегда целиком
  const CLOSING_FENCE = /\n {0,3}(`{3,}|~{3,})[ \t]*\n*$/;

  if (hljs) {
    marked.use({
      walkTokens(token) {
        if (token.type === 'code') {
          token.closed = token.codeBlockStyle === 'indented' || CLOSING_FENCE.test(token.raw);
        }
      },
      renderer: {
        code(token) {
          if (!token.closed && !finalPass) return false;   // обычный блок без подсветки
          const { html, language } = highlight(token.text, token.lang || '');
          const cls = language ? ` language-${escapeHtml(language)}` : '';
          return `<pre><code class="hljs${cls}">${html}</code></pre>\n`;
        },
      },
    });
  }

  // Все ссылки открываются во внешнем браузере (см. setWindowOpenHandler в main)
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName === 'A' && node.hasAttribute('href')) {
      node.setAttribute('target', '_blank');
      node.setAttribute('rel', 'noopener noreferrer');
    }
  });

  // final: ответ закончен (история, конец генерации) — подсветить все блоки кода;
  // breaks: одиночный перевод строки — <br> (сообщения пользователя: как набрал, так и видно)
  window.renderMarkdown = (text, { final = false, breaks = false } = {}) => {
    finalPass = final;
    let html;
    try {
      html = marked.parse(text || '', { breaks });
    } finally {
      finalPass = false;
    }
    // Модель может вернуть любой HTML — пропускаем только безопасные теги
    return DOMPurify.sanitize(html, {
      FORBID_TAGS: ['style', 'form', 'button', 'textarea', 'select'],
      ADD_ATTR: ['target'],
    });
  };
})();
