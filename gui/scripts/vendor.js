// Копирует браузерные сборки библиотек из node_modules в gui/renderer/vendor.
// Renderer работает в песочнице (без require), поэтому библиотеки
// подключаются обычными <script> из локальной папки.
// Запускается автоматически после npm install (postinstall).

import fs from 'node:fs';
import path from 'node:path';

const root = path.join(import.meta.dirname, '../..');
const dest = path.join(root, 'gui/renderer/vendor');

const FILES = {
  'marked.umd.js': 'node_modules/marked/lib/marked.umd.js',
  'purify.min.js': 'node_modules/dompurify/dist/purify.min.js',
};

fs.mkdirSync(dest, { recursive: true });
for (const [name, src] of Object.entries(FILES)) {
  fs.copyFileSync(path.join(root, src), path.join(dest, name));
  console.log(`vendor: ${src} -> gui/renderer/vendor/${name}`);
}
