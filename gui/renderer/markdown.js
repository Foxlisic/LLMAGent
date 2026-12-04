// Markdown -> безопасный HTML (marked + DOMPurify из папки vendor)

(() => {
  const { marked } = window;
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

  // Все ссылки открываются во внешнем браузере (см. setWindowOpenHandler в main)
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName === 'A' && node.hasAttribute('href')) {
      node.setAttribute('target', '_blank');
      node.setAttribute('rel', 'noopener noreferrer');
    }
  });

  window.renderMarkdown = (text) => {
    const html = marked.parse(text || '');
    // Модель может вернуть любой HTML — пропускаем только безопасные теги
    return DOMPurify.sanitize(html, {
      FORBID_TAGS: ['style', 'form', 'button', 'textarea', 'select'],
      ADD_ATTR: ['target'],
    });
  };
})();
