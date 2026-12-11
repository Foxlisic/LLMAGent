# Песочница: PHP CLI + composer + sqlite + Node.js/npm + ripgrep + pandoc (конвертация .md в PDF/HTML; этот же образ
# плюс poppler-utils (pdftocairo/pdftoppm) — растеризация готового PDF в JPG/PNG вне pandoc, см. ISSUE.md «PDF → JPG».
# запускает pandoc_convert одноразовым контейнером — PandocTools, pandoc_mode = docker).
# Плюс тулчейн AsmOS: nasm + qemu-system-i386 + FAT16-утилиты (сборка, запуск и проверка самой ОС).
# Собирается один раз: node cli/locai.js sandbox build [--php=8.3] (make sandbox-build)

ARG PHP_VERSION=8.3
# Node.js — для JS-проектов в песочнице (в том числе самого LocAI: npm ci && npm run check).
# Берём готовые node и npm из официального образа той же мажорной версии (как composer ниже):
# без apt-репозиториев и ключей. Образ bookworm: glibc в образе php (Debian bookworm/trixie) не старее.
ARG NODE_VERSION=22
FROM node:${NODE_VERSION}-bookworm-slim AS node

FROM php:${PHP_VERSION}-cli

# PHP в официальном образе собран из исходников, поэтому apt-пакеты php-gd/php-xml/php-ast
# не ставим: они тянут отдельный php из Debian с чужим extension_dir. Расширения ставим
# docker-php-ext-install (gd, xml-группа) и pecl (ast — его нет ни в образе, ни в Debian).
# pdo_sqlite и sqlite3 уже есть в официальном образе; добавляем консольный sqlite3, git/unzip для
# composer, ripgrep (rg — им ищет инструмент search, нужен и тестам LocAI) и частые расширения.
#   libicu-dev/libzip-dev      -> intl, zip
#   libpng/libjpeg/libfreetype/libwebp/zlib1g-dev -> gd (нужен хотя бы один формат)
#   libxml2-dev                -> xml/dom/simplexml/xmlreader/xmlwriter, если их нет в базе
#   pkg-config                 -> configure для gd
#
# pandoc/weasyprint — конвертация документов внутри контейнера (с тем же белым списком
# форматов и своего css, что и на хосте): pandoc 3.x и weasyprint берутся из Debian
# (trixie: pandoc 3.1.11, weasyprint 62.3; bookworm: 2.17 и 57.2). weasyprint — python-пакет,
# он тянет python3; fonts-* (URW, Liberation) — чтобы weasyprint было чем рисовать текст
# (без шрифтов PDF выходит пустым). Это осознанное утяжеление образа. Если PDF-движок
# не нужен, убери weasyprint и fonts-* и укажи в storage/config.json "pandoc_pdf_engine": ""
# (тогда pandoc сам выберет движок; для PDF ему понадобится texlive-xetex/texlive-latex).
# poppler-utils (pdftocairo, pdftoppm, pdfinfo) — растеризация PDF в JPG/PNG: pandoc в одну сторону
# не работает (он не читает PDF), поэтому PDF -> картинка — отдельный шаг, не pandoc_convert.
# pdftocairo берёт шрифты из fontconfig, то есть fonts-* выше нужны и ему.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      git unzip sqlite3 libstdc++6 ripgrep \
      pandoc weasyprint poppler-utils fonts-urw-base35 fonts-liberation \
      libicu-dev libzip-dev \
      libpng-dev libjpeg-dev libfreetype-dev libwebp-dev zlib1g-dev libxml2-dev pkg-config \
 && docker-php-ext-install -j"$(nproc)" intl zip bcmath \
 && docker-php-ext-configure gd --with-freetype --with-jpeg --with-webp \
 && docker-php-ext-install -j"$(nproc)" gd \
 && for ext in xml dom simplexml xmlreader xmlwriter; do \
      php -m | grep -qi "^${ext}$" || docker-php-ext-install -j"$(nproc)" "${ext}"; \
    done \
 && pecl install ast \
 && docker-php-ext-enable ast \
 && rm -rf /var/lib/apt/lists/* \
 && php -m | grep -qi '^pdo_sqlite$' \
 && php -m | grep -qi '^sqlite3$' \
 && php -m | grep -qi '^gd$' \
 && php -m | grep -qi '^ast$' \
 && php -m | grep -qi '^xml$' \
 && php -m | grep -qi '^dom$' \
 && rg --version >/dev/null

# Проверка, что инструменты конвертации на месте и работают (падает на сборке, а не в диалоге).
# --list-output-formats есть в pandoc 2.x и 3.x (--list-formats такого ключа нет);
# --embed-resources (самодостаточный html) — с pandoc 2.19, проверяем пробной конвертацией.
# PDF -> JPG: растеризатор (pdftocairo из poppler-utils) должен быть в образе и работать на PDF,
# который только что сделал weasyprint: страница в JPG, файл действительно JPEG (первые 3 байта).
# Без этого шага образ соберётся без pdftocairo молча.
RUN pandoc --version >/dev/null \
 && pandoc --list-output-formats | grep -qx html5 \
 && weasyprint --version >/dev/null \
 && printf '# ok\n' | pandoc --from=markdown --to=html5 --standalone --embed-resources \
      --metadata title=ok -o /tmp/ok.html \
 && printf '# ok\n' | pandoc --from=markdown --to=pdf --pdf-engine=weasyprint \
      --metadata title=ok -o /tmp/ok.pdf \
 && head -c 4 /tmp/ok.pdf | grep -q '%PDF' \
 && rm -f /tmp/ok.html \
 && pdftocairo -jpeg -r 100 /tmp/ok.pdf /tmp/ok-page \
 && od -An -tx1 -N3 "$(ls /tmp/ok-page*.jpg | head -n 1)" | tr -d ' \n' | grep -qx ffd8ff \
 && rm -f /tmp/ok.pdf /tmp/ok-page*.jpg

# AsmOS (самописная 32-битная ОС: boot/ + kernel/ на NASM, том FAT16, запуск в QEMU) —
# отдельный слой, чтобы сборка тулчейна ОС не сбрасывала кэш PHP-слоя. Окно не нужно:
# Makefile и tools/qrun.sh работают с -display none, вывод ядра — через -debugcon file:...
#   nasm            — ассемблер boot/, kernel/, user/ (-f bin и -f macho-подобный PE макросами)
#   qemu-system-x86 — даёт qemu-system-i386: -cpu 486, -m 16M, -drive/-device ide-hd,
#                     -debugcon, -device isa-debug-exit (итог самопроверки), screendump (PNG)
#   seabios         — BIOS для legacy-загрузки (MBR -> VBR -> loader). Указан явно:
#                     с --no-install-recommends он мог бы не установиться, а без него
#                     QEMU не стартует с диска — падение видно только при запуске ОС
#   qemu-utils      — qemu-img: разобрать disk/asmos.img, не трогая его
#   dosfstools      — mkfs.fat (создание тома FAT16 в Makefile), fsck.fat (make fsck —
#                     проверка тома AsmOS посторонним инструментом)
#   mtools          — mmd/mcopy/mdel/mdir/mshowfat: писать и читать файлы внутри образа
#                     без mount (в песочнице монтирование требует root)
#   fdisk           — sfdisk: таблица разделов, подпись диска, 55 AA
#   vim-common      — xxd: дампы MBR/VBR в make dump
#   gawk            — для разбора логов (Makefile и tools/ написаны на переносимом awk и
#                     работают и на mawk; mawk в образе остаётся)
# QEMU использует эмуляцию TCG: /dev/kvm контейнеру не обязателен. Для ускорения можно
# добавить контейнеру --device /dev/kvm — тогда тот же qemu-system-i386 пойдёт на KVM сам.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      nasm qemu-system-x86 qemu-utils seabios \
      dosfstools mtools fdisk xxd vim-common gawk \
 && rm -rf /var/lib/apt/lists/* \
 && command -v nasm qemu-system-i386 qemu-img mkfs.fat fsck.fat \
              mmd mcopy mdel mdir mshowfat sfdisk xxd gawk >/dev/null \
 && nasm -v \
 && qemu-system-i386 --version

# Сквозная проверка тулчейна ОС: NASM собирает MBR, который пишет 0 в порт 0xf4, а QEMU
# обязан завершиться кодом 2*0+1 (так ядро сообщает итог самопроверки в make test).
# Проверяются сразу три вещи: nasm, seabios (загрузка с диска) и TCG-эмуляция в контейнере.
# Падает на сборке образа, а не в диалоге.
RUN printf '%s\n' \
      'org 0x7c00' \
      'xor ax, ax' \
      'mov dx, 0xf4' \
      'out dx, ax' \
      'hlt' \
      'times 510-($-$$) db 0' \
      'db 0x55, 0xaa' > /tmp/smoke.asm \
 && nasm -f bin /tmp/smoke.asm -o /tmp/smoke.bin \
 && { timeout 60 qemu-system-i386 -cpu 486 -m 16M -boot c -rtc base=localtime \
        -display none -monitor stdio \
        -drive file=/tmp/smoke.bin,format=raw,if=none,id=smoke \
        -device ide-hd,drive=smoke,bus=ide.0,unit=0 \
        -device isa-debug-exit,iobase=0xf4,iosize=0x04 \
        </dev/null >/dev/null 2>&1; rc=$?; \
      [ "$rc" -eq 1 ] || { echo "sandbox: AsmOS toolchain smoke test failed (QEMU exit $rc, expected 1)"; exit 1; }; } \
 && rm -f /tmp/smoke.asm /tmp/smoke.bin

COPY --from=composer:2 /usr/bin/composer /usr/bin/composer

# node + npm/npx (npm — это node_modules/npm, ссылки как в официальном образе); проверка на сборке
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
 && node --version \
 && npm --version \
 && node -e "require('node:test'); process.exit(Number(process.versions.node.split('.')[0]) >= 22 ? 0 : 1)"

# Код выполняется не от root
RUN useradd --create-home --uid 1000 sandbox
USER sandbox
ENV HOME=/tmp \
    COMPOSER_HOME=/tmp/.composer \
    COMPOSER_ALLOW_SUPERUSER=0 \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false \
    NPM_CONFIG_AUDIT=false \
    ELECTRON_SKIP_BINARY_DOWNLOAD=1 \
    LC_ALL=C.UTF-8 \
    MTOOLS_SKIP_CHECK=1
WORKDIR /tmp/workspace
