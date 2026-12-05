#!/usr/bin/env node
// Консольный вход Node-версии агента (общее ядро — lib/, GUI подключит те же модули).
//
//   node cli/locai.js llm [use NAME]   модели из storage/llm.json / выбрать по умолчанию
//   node cli/locai.js config           настройки (storage/config.json): значения, откуда взяты, пояснения
//   node cli/locai.js tools ...        инструменты: list | add | edit NAME | remove NAME | enable NAME | disable NAME
//   node cli/locai.js sandbox ...      песочницы в Docker (build | start | exec | put | export | list | stop | cleanup)
//   node cli/locai.js pandoc check     готов ли pandoc_convert (docker/образ или pandoc хоста, движок, стили)
//   node cli/locai.js test [NAME ...]  тесты агента на модели (storage/tests.json; --list — список)
//   node cli/locai.js agents [NAME|N]  свои агенты (agents/<имя>/): список / запустить
//   node cli/locai.js --models         список моделей на сервере выбранной модели
//   node cli/locai.js "вопрос"         один вопрос, ответ потоком
//   node cli/locai.js                  диалог (/help — справка, /reset — очистить историю, /exit — выход)
//
//   --model=NAME                       модель из llm.json вместо выбранной в config.json
//   --root=DIR                         корень для инструментов и памяти (иначе tools_root из config.json)
//   --no-tools                         без инструментов
//   --no-memory                        без памяти проекта (MEMORY.md)
//   --no-sandbox                       без песочницы (инструменты sandbox_* не предлагаются)
//   --no-think                         не показывать размышления модели
//   --reasoning=LEVEL                  уровень рассуждений: none | minimal | low | medium | high | xhigh
//                                      (вместо reasoning_effort модели в llm.json); в диалоге — /think LEVEL
//
// Песочницы сеанса останавливаются при любом выходе: /exit, конец ввода, ошибка, Ctrl+C, SIGTERM/SIGHUP.
import readline from 'node:readline';
import { ROOT, SETTINGS, SETTINGS_FILE, loadConfig, resolveSettings } from '../config.js';
import { Client, LlmError, ModelRegistry, REASONING_LEVELS, checkReasoning, mask } from '../lib/llm/index.js';
import { SandboxError, SandboxManager } from '../lib/sandbox/index.js';
import { ToolRegistry } from '../lib/tools/index.js';
import { createSession, memoryStatus, pandocOptions } from '../lib/app/session.js';
import { TestRunner } from '../lib/testing/index.js';
import { PandocTools } from '../lib/tools/pandoc-tools.js';
import { formatStats, parseArgs, thinkingPrinter } from './output.js';
import { PandocCommand } from './pandoc-command.js';
import { SandboxCommand } from './sandbox-command.js';
import { TestCommand } from './test-command.js';
import { ToolsCommand } from './tools-command.js';
import { AgentsCommand } from './agents-command.js';
import { Prompter, InputClosed } from './prompter.js';


/** @type {Array<() => Promise<void>>} что сделать перед выходом (остановить песочницы сеанса) */
const onExit = [];

const USAGE = `
Команды диалога:
  /help, /?        эта справка
  /reset           очистить историю (системный промпт, память и инструменты остаются)
  /think [LEVEL]   уровень рассуждений: ${REASONING_LEVELS.join(' | ')} | default (как у модели в llm.json)
  /agents          свои агенты (agents/<имя>/): список, номер — запустить
  /exit, /quit     выход (или Ctrl+D)
  Ctrl+C           во время ответа — прервать ответ; в приглашении — выход
  Память проекта: MEMORY.md в корне дописывается к системному промпту (--no-memory — отключить)

Диалог и модели:
  node cli/locai.js "вопрос"      один вопрос, ответ потоком
  node cli/locai.js               диалог
  node cli/locai.js --models      модели на сервере выбранной
  node cli/locai.js llm           список моделей (* — выбранная)
  node cli/locai.js llm use NAME  выбрать модель по умолчанию
  node cli/locai.js --model=NAME  разово другая модель
  node cli/locai.js --reasoning=LEVEL  разово другой уровень рассуждений (у модели — reasoning_effort в llm.json)
  node cli/locai.js config        настройки (storage/config.json)

Инструменты (файлы проекта):
  node cli/locai.js tools list | add | edit NAME | remove NAME | enable NAME | disable NAME
  node cli/locai.js --root=DIR "вопрос"   искать и читать файлы в DIR
  node cli/locai.js --no-tools "вопрос"   без инструментов

Песочница в Docker:
  node cli/locai.js sandbox build [--php=8.3]        собрать образ
  node cli/locai.js sandbox start [--root=DIR]       запустить (проект → /tmp/workspace)
  node cli/locai.js sandbox exec ID "команда"        выполнить внутри
  node cli/locai.js sandbox put ID PATH < файл       записать файл внутрь
  node cli/locai.js sandbox export ID PATH [--dest=] перенести в проект (без удалений)
  node cli/locai.js sandbox list | stop ID|all | cleanup
  node cli/locai.js --no-sandbox "вопрос"            без инструментов sandbox_*

Документы:
  node cli/locai.js pandoc check                     готов ли pandoc_convert (.md → pdf/html)

Свои агенты (agents/<имя>/: agent.json + index.js):
  node cli/locai.js agents                           список
  node cli/locai.js agents NAME|N                    запустить (вопросы агента — из ввода)

Тесты агента на модели (storage/tests.json, отчёт — storage/test-results/):
  node cli/locai.js test [NAME ...] [--model=NAME]   прогнать все или выбранные
  node cli/locai.js test --list                      список тестов
Подробнее — в README.md`;

async function main() {
    const { flags, args } = parseArgs(process.argv.slice(2));
    const out = process.stdout;
    const tty = Boolean(out.isTTY);
    const dim = (/** @type {string} */ s) => (tty ? `\x1b[2m${s}\x1b[0m` : s);
    /** @type {Record<string, any>} */
    let config = loadConfig();

    if (args[0] === 'config') {
        return configCommand();
    }
    if (args[0] === 'sandbox') {
        const manager = new SandboxManager(config.docker_file, ROOT, config.sandbox_dir);
        return new SandboxCommand(manager, flags, config.tools_root).run(args.slice(1));
    }
    if (args[0] === 'pandoc') {
        const pandocRoot = typeof flags.root === 'string' ? flags.root : config.tools_root;
        return new PandocCommand(new PandocTools(pandocRoot, pandocOptions(config, ROOT))).run(args.slice(1));
    }
    const registry = new ToolRegistry(config.tools_file, config.allowed_commands);
    if (args[0] === 'tools') {
        return new ToolsCommand(registry).run(args.slice(1));
    }

    const models = new ModelRegistry(config.llm_file, config.config_file);
    if (args[0] === 'llm') {
        return llmCommand(models, args.slice(1));
    }
    config = models.apply(config, typeof flags.model === 'string' ? flags.model : null);
    if (flags.reasoning !== undefined) {
        config.reasoning_effort = checkReasoning(flags.reasoning === true ? '' : flags.reasoning, '--reasoning');
    }
    const modelReasoning = config.reasoning_effort ?? null;
    const client = new Client(config);

    if (args[0] === 'test') {
        const tests = new TestRunner(config, client, registry, ROOT, TestCommand.printer(tty, out));
        onExit.push(() => tests.shutdown()); // песочница теста останавливается и при Ctrl+C
        process.once('SIGINT', () => {
            out.write('\n');
            void finish(130);
        });
        const root = typeof flags.root === 'string' ? flags.root : null;
        return new TestCommand(tests, config.tests_file, config.test_results_dir, root, { out, tty }).run(args.slice(1), Boolean(flags.list));
    }

    if (args[0] === 'agents') {
        const prompter = new Prompter(process.stdin, out);
        const input = {
            ask: async (/** @type {string} */ q) => {
                try {
                    return await prompter.ask(q.replace(/:\s*$/, ''), '', true);
                } catch (e) {
                    if (e instanceof InputClosed) return null;
                    throw e;
                }
            },
        };
        const cmd = new AgentsCommand(config, client, { out, tty, think: !flags['no-think'], input });
        try {
            if (args[1] === undefined) {
                cmd.list();
                return 0;
            }
            return await cmd.run(args[1]);
        } finally {
            prompter.close();
        }
    }

    if (flags.models) {
        for (const id of await client.models()) {
            out.write(id + '\n');
        }
        return 0;
    }

    // Сеанс агента (общий с GUI): память проекта, инструменты, pandoc, песочница — lib/app/session.js
    const printer = thinkingPrinter(out, tty, !flags['no-think']);
    const session = await createSession(config, client, {
        root: typeof flags.root === 'string' ? flags.root : config.tools_root,
        baseDir: ROOT,
        tools: !flags['no-tools'],
        memory: !flags['no-memory'],
        sandbox: !flags['no-sandbox'],
        log: (kind, text) => {
            printer.end();
            out.write(dim(`[${kind}] ${text}`) + '\n');
        },
    });
    onExit.push(() => session.shutdown());
    const { agent, runner } = session;
    const reportMemory = () => out.write(dim('[memory] ' + memoryStatus(session, config, Boolean(flags['no-memory']))) + '\n');

    /** @param {string} text */
    const ask = async (text) => {
        const controller = new AbortController();
        const onSigint = () => controller.abort();
        process.on('SIGINT', onSigint);
        try {
            const response = await agent.ask(text, printer.onDelta, { signal: controller.signal });
            printer.end();
            out.write('\n' + dim(formatStats(response, agent.contextUsed(), agent.contextLimit(), agent.compactedChars())) + '\n');
        } catch (e) {
            printer.end();
            throw e;
        } finally {
            process.off('SIGINT', onSigint);
        }
    };

    if (args.length > 0) {
        reportMemory();
        await ask(args.join(' '));
        return 0;
    }

    out.write(`Модель: ${config.llm} (${await client.model()})`
        + (client.reasoning() !== null ? `, рассуждения: ${client.reasoning()}` : '')
        + (client.proxyShown() ? `, прокси ${client.proxyShown()}` : '')
        + (runner === null ? '' : '. Инструменты: ' + runner.names().join(', '))
        + '. Команды: /help — справка, /reset — очистить историю, /exit — выход\n');
    reportMemory();

    const rl = readline.createInterface({ input: process.stdin, output: out, terminal: tty });
    rl.on('SIGINT', () => rl.close());
    rl.setPrompt('\n> ');
    // Один источник строк и для диалога, и для вопросов агентов (/agents): с вводом из pipe строки приходят
    // пачкой, и rl.question их бы не увидел
    const lines = rl[Symbol.asyncIterator]();
    const nextLine = async () => {
        const next = await lines.next();
        return next.done ? null : String(next.value);
    };
    rl.prompt();
    for (;;) {
        const raw = await nextLine();
        if (raw === null) break;
        const line = raw.trim();
        if (line === '/exit' || line === '/quit') {
            break;
        }
        if (line === '/help' || line === '/?') {
            out.write(USAGE + '\n');
        } else if (line === '/reset') {
            agent.reset();
            out.write('История очищена\n');
        } else if (line === '/agents') {
            const ask = async (/** @type {string} */ q) => {
                out.write(q);
                return nextLine();
            };
            const cmd = new AgentsCommand(config, client, { out, tty, think: !flags['no-think'], input: { ask } });
            await cmd.choose();
        } else if (line === '/think' || line.startsWith('/think ')) {
            const arg = line.slice(6).trim();
            try {
                if (arg !== '') {
                    client.setReasoning(arg === 'default' ? modelReasoning : checkReasoning(arg, '/think'));
                }
                out.write(`Рассуждения: ${client.reasoning() ?? 'как решит сервер (уровень не задан)'}`
                    + (arg === '' ? `. Сменить: /think ${REASONING_LEVELS.join('|')}|default` : '') + '\n');
            } catch (e) {
                out.write(`${e instanceof Error ? e.message : e}\n`);
            }
        } else if (line !== '') {
            rl.pause();
            try {
                await ask(line);
            } catch (e) {
                if (!(e instanceof LlmError) && !(e instanceof SandboxError)) {
                    throw e;
                }
                out.write(`\nОшибка: ${e.message}\n`);
            }
            rl.resume();
        }
        rl.prompt();
    }
    rl.close();
    return 0;
}

/**
 * node cli/locai.js config — настройки: значение, откуда взято (config.json / по умолчанию / окружение), пояснение.
 */
function configCommand() {
    const out = process.stdout;
    const tty = Boolean(out.isTTY);
    const dim = (/** @type {string} */ s) => (tty ? `\x1b[2m${s}\x1b[0m` : s);
    out.write(`Настройки: ${SETTINGS_FILE}\n`);
    for (const [key, r] of Object.entries(resolveSettings())) {
        out.write(`\n${key} = ${JSON.stringify(r.value)}  ${dim('(' + r.source + ')')}\n`);
        out.write(dim(`  ${SETTINGS[key].help}`) + '\n');
    }
    out.write('\nМодели — storage/llm.json (node cli/locai.js llm), выбранная — поле "model" в config.json.\n');
    return 0;
}

/**
 * node cli/locai.js llm            — модели из storage/llm.json, * — выбранная
 * node cli/locai.js llm use NAME   — выбрать модель по умолчанию (storage/config.json)
 * @param {ModelRegistry} models
 * @param {string[]} args
 */
function llmCommand(models, args) {
    const out = process.stdout;
    if ((args[0] ?? 'list') === 'use') {
        if (args[1] === undefined) {
            out.write('node cli/locai.js llm use NAME\n');
            return 1;
        }
        models.select(args[1]);
        out.write(`Модель по умолчанию: ${args[1]}\n`);
        return 0;
    }
    const selected = models.selected();
    for (const [name, m] of Object.entries(models.all())) {
        out.write(`\n${name === selected ? '* ' : '  '}${name}\n`);
        if (m.description) {
            out.write(`    ${m.description}\n`);
        }
        out.write(`    ${m.base_url}  модель: ${m.model ?? '(первая с сервера)'}  поток: ${(m.stream ?? true) ? 'да' : 'нет'}\n`);
        if (m.reasoning_effort || m.reasoning_budget_tokens) {
            out.write(`    рассуждения: ${m.reasoning_effort ?? '(как у сервера)'}`
                + (m.reasoning_budget_tokens ? `, не больше ${m.reasoning_budget_tokens} токенов` : '') + '\n');
        }
        if (m.proxy) {
            out.write(`    прокси: ${mask(m.proxy)}\n`);
        }
        if (m.api_key_env) {
            out.write(`    ключ: $${m.api_key_env} (${ModelRegistry.apiKey(m) !== null ? 'задан' : 'НЕ задан'})\n`);
        } else if (m.api_key) {
            out.write('    ключ: в llm.json\n');
        }
    }
    out.write('\nРазово другая модель: --model=NAME. По умолчанию: node cli/locai.js llm use NAME\n');
    return 0;
}

/**
 * Перед выходом — остановить песочницы сеанса (один раз, даже если сигналы приходят повторно).
 * @param {number} code
 */
let exiting = false;
async function finish(code) {
    if (exiting) {
        return;
    }
    exiting = true;
    for (const task of onExit.splice(0)) {
        try {
            await task();
        } catch {
            // выход важнее: ошибка остановки уже показана через лог песочницы
        }
    }
    process.exit(code);
}

// SIGTERM / SIGHUP (закрыли терминал, kill) — тоже с остановкой песочниц. SIGINT обрабатывает диалог:
// во время ответа он прерывает ответ, в приглашении — завершает диалог.
for (const signal of /** @type {const} */ (['SIGTERM', 'SIGHUP'])) {
    process.on(signal, () => {
        process.stdout.write('\n');
        void finish(130);
    });
}

main().then(
    (code) => finish(code),
    (e) => {
        const known = e instanceof LlmError || e instanceof SandboxError;
        process.stderr.write(`Ошибка: ${known ? e.message : (e?.stack ?? e)}\n`);
        return finish(1);
    },
);
