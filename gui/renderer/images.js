// ---------- Картинки: вложения к вопросу и показ в ленте ----------
// Вложения: «+» под полем ввода, вставка из буфера (Ctrl+V), перетаскивание на поле. Только PNG и JPEG, до 8 штук,
// до 20 МБ каждая; main всё равно проверит и пересоберёт их сам (gui/main/images.js) — здесь только подсказки.
// В ленте: картинки вопроса (пересобранный PNG из БД через blob:) и под каждой — что распознала модель.
// Подключается до renderer.js: только функции и обработчики, общие переменные renderer.js — при вызове.

const ATTACH_MAX = 8;
const ATTACH_MAX_BYTES = 20 * 1024 * 1024;
const ATTACH_TYPES = ['image/png', 'image/jpeg'];

const attachmentsEl = document.getElementById('attachments');
const attachError = document.getElementById('attach-error');
const fileInput = document.getElementById('file-input');
const composerEl = document.getElementById('composer');

/** @type {{file: File, url: string}[]} */
let attachments = [];

function hasAttachments() {
  return attachments.length > 0;
}

function showAttachError(err) {
  const text = err === null ? '' : String(err?.message ?? err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  attachError.textContent = text;
  attachError.hidden = text === '';
}

function addFiles(files) {
  showAttachError(null);
  for (const file of files) {
    if (!ATTACH_TYPES.includes(file.type)) {
      showAttachError(`«${file.name}»: можно только PNG или JPEG`);
      continue;
    }
    if (file.size > ATTACH_MAX_BYTES) {
      showAttachError(`«${file.name}»: больше 20 МБ`);
      continue;
    }
    if (attachments.length >= ATTACH_MAX) {
      showAttachError(`Не больше ${ATTACH_MAX} картинок к сообщению`);
      break;
    }
    attachments.push({ file, url: URL.createObjectURL(file) });
  }
  renderAttachments();
}

function renderAttachments() {
  attachmentsEl.replaceChildren(...attachments.map((a, i) => {
    const box = document.createElement('div');
    box.className = 'attachment';
    box.title = a.file.name;
    const img = document.createElement('img');
    img.src = a.url;
    img.alt = a.file.name;
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'attachment-del';
    del.title = 'Убрать';
    del.setAttribute('aria-label', `Убрать ${a.file.name}`);
    del.textContent = '×';
    del.addEventListener('click', () => {
      URL.revokeObjectURL(a.url);
      attachments.splice(i, 1);
      renderAttachments();
    });
    box.append(img, del);
    return box;
  }));
  attachmentsEl.hidden = attachments.length === 0;
  updateSendButton();
}

// Данные для отправки: имя и байты файла
async function attachmentData() {
  return Promise.all(attachments.map(async (a) => ({
    name: a.file.name || 'картинка.png',
    data: new Uint8Array(await a.file.arrayBuffer()),
  })));
}

function clearAttachments() {
  for (const a of attachments) URL.revokeObjectURL(a.url);
  attachments = [];
  showAttachError(null);
  renderAttachments();
}

document.getElementById('btn-attach').addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => {
  addFiles([...fileInput.files]);
  fileInput.value = '';
});

// Вставка из буфера: картинки — во вложения, текст — как обычно
document.getElementById('composer-input').addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith('image/'));
  if (files.length === 0) return;
  e.preventDefault();
  // у вставленной картинки имени нет — даём своё
  addFiles(files.map((f, i) => (f.name && f.name !== 'image.png' ? f : new File([f], `вставка-${Date.now()}-${i + 1}.png`, { type: f.type }))));
});

composerEl.addEventListener('dragover', (e) => {
  if (!e.dataTransfer?.types.includes('Files')) return;
  e.preventDefault();
  composerEl.classList.add('drop-over');
});
composerEl.addEventListener('dragleave', (e) => {
  if (!composerEl.contains(e.relatedTarget)) composerEl.classList.remove('drop-over');
});
composerEl.addEventListener('drop', (e) => {
  composerEl.classList.remove('drop-over');
  if (!e.dataTransfer?.files?.length) return;
  e.preventDefault();
  addFiles([...e.dataTransfer.files]);
});

// ---------- В ленте ----------

/** id картинки → blob:-URL (данные из main один раз) */
const imageUrls = new Map();

async function imageUrl(id) {
  let url = imageUrls.get(id);
  if (url === undefined) {
    const data = await window.api.chat.image(id);
    url = URL.createObjectURL(new Blob([data], { type: 'image/png' }));
    imageUrls.set(id, url);
  }
  return url;
}

const IMAGE_STATUS = {
  pending: 'Распознаётся…',
  done: 'Распознано',
  error: 'Не распознана',
  skipped: 'Не распознавалась',
};

// Картинки вопроса: превью (щелчок — крупно) и под каждой — описание от модели
function renderImages(images) {
  const box = document.createElement('div');
  box.className = 'message-images';
  for (const img of images) box.append(renderImage(img));
  return box;
}

function renderImage(img) {
  const fig = document.createElement('figure');
  fig.className = `message-image image-${img.status}`;
  fig.dataset.image = img.id;
  const pic = document.createElement('img');
  pic.alt = img.name;
  pic.title = `${img.name}, ${img.width}×${img.height}`;
  pic.width = Math.min(img.width, 240);
  imageUrl(img.id).then((url) => { pic.src = url; }, (err) => console.error(err));
  pic.addEventListener('click', () => fig.classList.toggle('zoomed'));
  const cap = document.createElement('details');
  cap.className = 'image-caption';
  const sum = document.createElement('summary');
  sum.textContent = `${IMAGE_STATUS[img.status] ?? img.status} · #${img.id}`;
  const text = document.createElement('div');
  text.className = 'image-description';
  text.textContent = img.description;
  cap.append(sum, text);
  cap.hidden = img.status === 'pending' && !img.description;
  fig.append(pic, cap);
  return fig;
}

window.api.chat.onImage(({ chatId, image }) => {
  if (chatId !== currentChatId) return;
  const old = document.querySelector(`.message-image[data-image="${image.id}"]`);
  if (!old) return;
  const open = old.querySelector('.image-caption')?.open ?? false;
  const fresh = renderImage(image);
  fresh.querySelector('.image-caption').open = open;
  old.replaceWith(fresh);
});

// ---------- Картинки в ответе (show_image) ----------
// Модель вставляет ![подпись](image:N) — окно показывает там картинку N этого ответа; не вставленные — внизу
// ответа. Ссылки image:N превращаются в #locai-image-N до Markdown (DOMPurify пропускает только обычные адреса),
// после — подставляется blob: картинки из БД. Чужие и несуществующие номера — пометкой.

/** id ответа → его картинки (из истории и событий chat:attach) */
const answerImages = new Map();

function withImageLinks(text) {
  return String(text ?? '').replace(/\]\(\s*<?image:(\d+)>?\s*\)/g, '](#locai-image-$1)');
}

function placeImages(node) {
  const id = Number(node.dataset.id);
  const own = answerImages.get(id) ?? [];
  const used = new Set();
  for (const img of node.querySelectorAll('.message-text img[src^="#locai-image-"]')) {
    const n = Number(img.getAttribute('src').slice('#locai-image-'.length));
    const known = own.find((x) => x.id === n);
    if (!known) {
      const miss = document.createElement('span');
      miss.className = 'image-missing';
      miss.textContent = `[нет картинки #${n}]`;
      img.replaceWith(miss);
      continue;
    }
    used.add(n);
    img.removeAttribute('src');
    img.classList.add('answer-image');
    img.title = known.description || known.name;
    img.addEventListener('load', () => afterGrow(), { once: true }); // картинка выросла — лента следует
    imageUrl(n).then((url) => { img.src = url; }, (err) => console.error(err));
    img.addEventListener('click', () => img.classList.toggle('zoomed'));
  }
  const box = node.querySelector('.message-attachments');
  if (!box) return;
  const rest = own.filter((x) => !used.has(x.id));
  box.replaceChildren(...rest.map((x) => {
    const fig = document.createElement('figure');
    fig.className = 'answer-attachment';
    const img = document.createElement('img');
    img.className = 'answer-image';
    img.alt = x.description || x.name;
    img.title = `${x.name}, ${x.width}×${x.height}`;
    img.addEventListener('load', () => afterGrow(), { once: true });
    imageUrl(x.id).then((url) => { img.src = url; }, (err) => console.error(err));
    img.addEventListener('click', () => img.classList.toggle('zoomed'));
    fig.append(img);
    if (x.description) {
      const cap = document.createElement('figcaption');
      cap.textContent = x.description;
      fig.append(cap);
    }
    return fig;
  }));
  box.hidden = rest.length === 0;
}

window.api.chat.onAttach(({ chatId, messageId, image }) => {
  answerImages.set(messageId, [...(answerImages.get(messageId) ?? []), image]);
  if (chatId !== currentChatId) return;
  const node = findMessage(messageId);
  if (node) placeImages(node);
});
