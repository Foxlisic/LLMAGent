# Песочница: PHP CLI + composer + sqlite + Node.js/npm + ripgrep + pandoc (конвертация .md в PDF/HTML; этот же образ
# запускает pandoc_convert одноразовым контейнером — PandocTools, pandoc_mode = docker).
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
# pdo_sqlite и sqlite3 уже есть в официальном образе; добавляем консольный sqlite3,
# git/unzip для composer, ripgrep (rg — им ищет инструмент search, нужен и тестам LocAI) и частые расширения.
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
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      git unzip sqlite3 libstdc++6 ripgrep \
      pandoc weasyprint fonts-urw-base35 fonts-liberation \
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
RUN pandoc --version >/dev/null \
 && pandoc --list-output-formats | grep -qx html5 \
 && weasyprint --version >/dev/null \
 && printf '# ok\n' | pandoc --from=markdown --to=html5 --standalone --embed-resources \
      --metadata title=ok -o /tmp/ok.html \
 && printf '# ok\n' | pandoc --from=markdown --to=pdf --pdf-engine=weasyprint \
      --metadata title=ok -o /tmp/ok.pdf \
 && head -c 4 /tmp/ok.pdf | grep -q '%PDF' \
 && rm -f /tmp/ok.html /tmp/ok.pdf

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
    ELECTRON_SKIP_BINARY_DOWNLOAD=1
WORKDIR /tmp/workspace
