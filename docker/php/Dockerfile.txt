# Песочница для PHP: CLI + composer + sqlite.
# Собирается один раз: php bin/chat.php sandbox build [--php=8.3]

ARG PHP_VERSION=8.3
FROM php:${PHP_VERSION}-cli

# pdo_sqlite и sqlite3 уже есть в официальном образе; добавляем консольный sqlite3,
# git/unzip для composer и пару частых расширений
RUN apt-get update \
 && apt-get install -y --no-install-recommends git unzip sqlite3 libicu-dev libzip-dev \
 && docker-php-ext-install -j"$(nproc)" intl zip bcmath \
 && rm -rf /var/lib/apt/lists/* \
 && php -m | grep -qi '^pdo_sqlite$' \
 && php -m | grep -qi '^sqlite3$'

COPY --from=composer:2 /usr/bin/composer /usr/bin/composer

# Код выполняется не от root
RUN useradd --create-home --uid 1000 sandbox
USER sandbox
ENV HOME=/tmp \
    COMPOSER_HOME=/tmp/.composer \
    COMPOSER_ALLOW_SUPERUSER=0
WORKDIR /tmp/workspace
