# Песочница для PHP: CLI + composer + sqlite.
# Собирается один раз: php bin/chat.php sandbox build [--php=8.3]

ARG PHP_VERSION=8.3
FROM php:${PHP_VERSION}-cli

# PHP в официальном образе собран из исходников, поэтому apt-пакеты php-gd/php-xml/php-ast
# не ставим: они тянут отдельный php из Debian с чужим extension_dir. Расширения ставим
# docker-php-ext-install (gd, xml-группа) и pecl (ast — его нет ни в образе, ни в Debian).
# pdo_sqlite и sqlite3 уже есть в официальном образе; добавляем консольный sqlite3,
# git/unzip для composer и частые расширения.
#   libicu-dev/libzip-dev      -> intl, zip
#   libpng/libjpeg/libfreetype/libwebp/zlib1g-dev -> gd (нужен хотя бы один формат)
#   libxml2-dev                -> xml/dom/simplexml/xmlreader/xmlwriter, если их нет в базе
#   pkg-config                 -> configure для gd
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      git unzip sqlite3 \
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
 && php -m | grep -qi '^dom$'

COPY --from=composer:2 /usr/bin/composer /usr/bin/composer

# Код выполняется не от root
RUN useradd --create-home --uid 1000 sandbox
USER sandbox
ENV HOME=/tmp \
    COMPOSER_HOME=/tmp/.composer \
    COMPOSER_ALLOW_SUPERUSER=0
WORKDIR /tmp/workspace
