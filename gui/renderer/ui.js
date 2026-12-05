// ---------- Общее для окна ----------
// Подключается первым: только функции.

// Поле ввода растёт по тексту: не ниже исходной высоты (rows), не выше max (px; 0 — без предела, дальше —
// прокрутка внутри поля). Исходная высота запоминается при первом показе.
function autosize(el, max = 0) {
  if (!el.isConnected) return;
  if (!el.dataset.minH) {
    if (el.offsetHeight === 0) return; // ещё не показано — подгоним при вводе
    el.dataset.minH = String(el.offsetHeight);
  }
  const min = Number(el.dataset.minH);
  const limit = max > 0 ? max : Number(el.dataset.maxK ?? 0) * min || Infinity;
  el.style.height = 'auto';
  const want = Math.max(min, el.scrollHeight + (el.offsetHeight - el.clientHeight));
  el.style.height = `${Math.min(want, limit)}px`;
  el.style.overflowY = want > limit ? 'auto' : 'hidden';
}

// Подключить авто-высоту к полю (и подогнать сразу после отрисовки)
function autosizeOn(el, maxK = 0) {
  if (maxK > 0) el.dataset.maxK = String(maxK);
  el.addEventListener('input', () => autosize(el));
  requestAnimationFrame(() => autosize(el));
  return el;
}

// Все поля в разделе страницы — с авто-высотой (свойства, профили)
function autosizeAll(root) {
  for (const ta of root.querySelectorAll('textarea')) autosizeOn(ta);
}

// Раскрыли блок (<details>) — подогнать поля внутри: до раскрытия у них не было высоты
document.addEventListener('toggle', (e) => {
  if (e.target.open) for (const ta of e.target.querySelectorAll('textarea')) autosize(ta);
}, true);
