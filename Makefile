# LocAI — быстрый доступ к частым командам `php bin/chat.php`.
#
#   make                      диалог (то же, что php bin/chat.php)
#   make tools                список инструментов; редактирование: make tool-edit NAME=search
#   make help                 все цели и переменные
#
# Переменные (пример: make chat Q="Привет" MODEL=ollama):
#   Q=вопрос                 вопрос (chat, once)
#   MODEL=имя                модель из storage/llm.json (--model=)
#   ROOT=/путь               папка, с которой работает агент (--root=)
#   NAME=имя                 имя инструмента / модели / теста (tool-edit, llm-use, test-chat)
#   ID=ид                    id песочницы (sandbox-exec, sandbox-export, sandbox-stop)
#   SRC=путь DEST=путь       файл в песочнице и куда в проекте (sandbox-export)
#   CMD="команда"            команда внутри песочницы (sandbox-exec)
#   NAMES="a b"              имена тестов (test)
#   PHP=8.3 NET=bridge       версия PHP и сеть песочницы (sandbox-build, sandbox-up)
#   OUT=папка                куда положить архив (pack), по умолчанию — папка выше проекта

SHELL     := /bin/sh
CHAT      := php bin/chat.php
Q         ?=
MODEL     ?=
ROOT      ?=
NAME      ?=
ID        ?=
SRC       ?=
DEST      ?=
CMD       ?=
NAMES     ?=
PHP       ?=
NET       ?=
OUT       ?= ..

# флаги диалога из переменных
DIALOG_FLAGS :=$(strip \
	$(if $(MODEL),--model=$(MODEL)) \
	$(if $(ROOT),--root=$(ROOT)))

# --- диалог ---------------------------------------------------------------------
chat: ## диалог: make [chat] [Q="вопрос"] [MODEL=имя] [ROOT=/путь]
	$(CHAT) $(DIALOG_FLAGS) $(if $(Q),"$(Q)")

.PHONY: chat chat-nt chat-nm once models
chat-nt: ## диалог без инструментов (--no-tools)
	$(CHAT) --no-tools $(DIALOG_FLAGS) $(if $(Q),"$(Q)")

chat-nm: ## диалог без памяти проекта (--no-memory)
	$(CHAT) --no-memory $(DIALOG_FLAGS) $(if $(Q),"$(Q)")

once: ## один вопрос: make once Q="Привет, кто ты?"
	$(if $(Q),,$(error укажите вопрос: make once Q="..."))
	$(CHAT) $(DIALOG_FLAGS) "$(Q)"

models: ## модели на сервере выбранной модели (--models)
	$(CHAT) --models $(if $(MODEL),--model=$(MODEL))

# --- модели ---------------------------------------------------------------------
.PHONY: llm llm-use
llm: ## модели из storage/llm.json (* — выбранная)
	$(CHAT) llm

llm-use: ## выбрать модель по умолчанию: make llm-use NAME=ollama
	$(if $(NAME),,$(error укажите модель: make llm-use NAME=ollama))
	$(CHAT) llm use $(NAME)

# --- инструменты (storage/tool.json) --------------------------------------------
.PHONY: tools tools-add tool-edit tool-remove tool-enable tool-disable
tools: ## список инструментов
	$(CHAT) tools list

tools-add: ## добавить инструмент (вопрос-ответ)
	$(CHAT) tools add

tool-edit: ## изменить инструмент: make tool-edit NAME=search
	$(if $(NAME),,$(error укажите инструмент: make tool-edit NAME=search))
	$(CHAT) tools edit $(NAME)

tool-remove: ## удалить инструмент: make tool-remove NAME=search
	$(if $(NAME),,$(error укажите инструмент: make tool-remove NAME=search))
	$(CHAT) tools remove $(NAME)

tool-enable: ## включить инструмент: make tool-enable NAME=search
	$(if $(NAME),,$(error укажите инструмент: make tool-enable NAME=search))
	$(CHAT) tools enable $(NAME)

tool-disable: ## отключить инструмент: make tool-disable NAME=search
	$(if $(NAME),,$(error укажите инструмент: make tool-disable NAME=search))
	$(CHAT) tools disable $(NAME)

# --- песочница (Docker) ---------------------------------------------------------
.PHONY: sandbox sandbox-build sandbox-up sandbox-exec sandbox-export sandbox-stop sandbox-cleanup
sandbox: ## список песочниц
	$(CHAT) sandbox list

sandbox-build: ## собрать образ песочницы: make sandbox-build PHP=8.3
	$(CHAT) sandbox build $(if $(PHP),--php=$(PHP))

sandbox-up: ## запустить песочницу: make sandbox-up [PHP=8.3] [NET=bridge] [ROOT=/путь]
	$(CHAT) sandbox start $(if $(PHP),--php=$(PHP)) $(if $(NET),--network=$(NET)) $(if $(ROOT),--root=$(ROOT))

sandbox-exec: ## команда внутри: make sandbox-exec ID=abc123 CMD="php -v"
	$(if $(ID),,$(error укажите id: make sandbox-exec ID=abc123 CMD="php -v"))
	$(if $(CMD),,$(error укажите команду: make sandbox-exec ID=abc123 CMD="php -v"))
	$(CHAT) sandbox exec $(ID) "$(CMD)"

sandbox-export: ## перенести в проект: make sandbox-export ID=abc123 SRC=src/X.php [DEST=src/X.php]
	$(if $(ID),,$(error укажите id: make sandbox-export ID=abc123 SRC=src/X.php))
	$(if $(SRC),,$(error укажите файл: make sandbox-export ID=abc123 SRC=src/X.php))
	$(CHAT) sandbox export $(ID) $(SRC) $(if $(DEST),--dest=$(DEST))

sandbox-stop: ## остановить: make sandbox-stop ID=abc123   (или ID=all)
	$(if $(ID),,$(error укажите id или all: make sandbox-stop ID=all))
	$(CHAT) sandbox stop $(ID)

sandbox-cleanup: ## удалить осиротевшие песочницы (от умерших процессов)
	$(CHAT) sandbox cleanup

# --- тесты и проверка -----------------------------------------------------------
.PHONY: test test-list test-chat offline lint check all
test: ## тесты агента на модели: make test [NAMES="chat_basic llm_tools"]
	$(CHAT) test $(NAMES)

test-list: ## список тестов из storage/tests.json
	$(CHAT) test --list

test-chat: ## один тест: make test-chat NAME=chat_basic
	$(if $(NAME),,$(error укажите тест: make test-chat NAME=chat_basic))
	$(CHAT) test $(NAME)

offline: ## офлайн-тесты кода (без модели и Docker)
	php test/project_memory.php && php test/sandbox_network.php && php test/context_compaction.php && php test/chat_folding.php && php test/pandoc_tool.php && php test/pandoc_docker.php && php test/memory_tool.php

lint: ## проверка синтаксиса PHP (php -l по src, bin, test, конфигам)
	@fail=0; \
	for f in bootstrap.php config.php bin/chat.php $$(find src bin test -name '*.php'); do \
		php -l "$$f" > /dev/null || { echo "SYNTAX $$f"; fail=1; }; \
	done; \
	if [ $$fail -eq 0 ]; then echo "lint: OK"; else exit 1; fi

check: lint offline ## lint + офлайн-тесты (PHP)

# --- Node.js (перенос с PHP идёт по шагам; ядро в lib/, консоль — cli/locai.js) ---
.PHONY: node-install node-check node-chat node-test
node-install: ## Node: зависимости (npm ci, нужен Node 22+)
	npm ci

node-check: ## Node: проверка типов (tsc по JSDoc) + тесты spec/ (без модели и Docker)
	npm run check

node-chat: ## Node: агент — диалог или один вопрос: make node-chat [Q="вопрос"] [MODEL=имя]
	node cli/locai.js $(if $(MODEL),--model=$(MODEL)) $(if $(Q),"$(Q)")

node-test: ## Node: тесты агента на модели: make node-test [NAMES="chat_basic search_class"] [MODEL=имя]
	node cli/locai.js test $(if $(MODEL),--model=$(MODEL)) $(NAMES)

all: lint offline test ## lint + офлайн-тесты + тесты агента на модели

# --- служебное ------------------------------------------------------------------
.PHONY: clean help _targets pack
# Архив для Claude: всё без .git и runtime, внутри REVISION (коммит, его дата, ветка, время упаковки,
# незакоммиченные файлы). Дата и время в имени — чтобы архивы шли по порядку.
# REVISION живёт только в архиве: создаётся перед упаковкой и сразу удаляется.
pack: ## архив проекта для Claude: ../<папка>-<дата>-<время>-<коммит>.tgz без .git (OUT=папка)
	@name=$$(basename "$$PWD"); \
	rev=$$(git rev-parse --short HEAD 2>/dev/null || echo nogit); \
	stamp=$$(date '+%Y%m%d-%H%M'); \
	{ echo "commit: $$(git rev-parse HEAD 2>/dev/null || echo unknown)"; \
	  echo "branch: $$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo unknown)"; \
	  echo "commit date: $$(git log -1 --format=%ci 2>/dev/null || echo unknown)"; \
	  echo "packed: $$(date '+%Y-%m-%d %H:%M:%S %z')"; \
	  echo "uncommitted (git status --porcelain):"; \
	  git status --porcelain 2>/dev/null | grep -v ' REVISION$$' || true; } > REVISION; \
	out="$(OUT)/$$name-$$stamp-$$rev.tgz"; \
	tar czf "$$out" -C .. \
	    --exclude=.git --exclude=.idea --exclude=vendor --exclude=node_modules \
	    --exclude=.env --exclude='*.tgz' \
	    --exclude="$$name/storage/sandboxes" --exclude="$$name/storage/test-results" \
	    "$$name"; rc=$$?; rm -f REVISION; \
	if [ $$rc -ne 0 ]; then echo "pack: ошибка tar ($$rc)"; exit $$rc; fi; \
	echo "архив: $$out ($$(du -h "$$out" | cut -f1), коммит $$rev)"; \
	if [ -n "$$(git status --porcelain 2>/dev/null)" ]; then echo "внимание: есть незакоммиченные изменения (список — в REVISION)"; fi


clean: ## удалить временные песочницы и отчёты тестов (storage/sandboxes, storage/test-results)
	rm -rf storage/sandboxes storage/test-results

_targets:
	@awk 'BEGIN{FS=":.*## "}; /^[A-Za-z0-9_-]+:.*## /{printf "  %-16s %s\n", $$1, $$2}' $(MAKEFILE_LIST)

help: _targets
	@echo ''
	@echo ' Переменные: Q="вопрос" MODEL=имя ROOT=/путь NAME=имя ID=песочница'
	@echo '             CMD="команда" NAMES="тесты" PHP=8.3 NET=bridge SRC=путь DEST=путь OUT=папка'
	@echo ''
	@echo ' Примеры: make | make once Q="Привет" | make llm-use NAME=ollama |'
	@echo '          make tool-edit NAME=search | make sandbox-up |'
	@echo '          make sandbox-exec ID=abc CMD="php -v" | make test NAMES="chat_basic" | make offline'
	@echo '          make pack | make pack OUT=~/Downloads'
