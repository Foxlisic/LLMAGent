#!/usr/bin/env node
// Консольный вход Node-версии агента (общее ядро — lib/, GUI подключит те же модули).
//
//   node cli/locai.js llm [use NAME]   модели из storage/llm.json / выбрать по умолчанию
//   node cli/locai.js --models         список моделей на сервере выбранной модели
//   node cli/locai.js "вопрос"         один вопрос, ответ потоком
//   node cli/locai.js                  диалог (/help — справка, /reset — очистить историю, /exit — выход)
//
//   --model=NAME                       модель из llm.json вместо выбранной в config.json
//   --no-think                         не показывать размышления модели
//
// Перенос с PHP идёт по шагам: инструменты, память, песочница и тесты агента пока только в
// php bin/chat.php. Здесь — простой диалог с моделью без инструментов.
import readline from 'node:readline';
import { loadConfig } from '../config.js';
import { Client, LlmError, ModelRegistry, mask } from '../lib/llm/index.js';
import { formatStats, parseArgs, thinkingPrinter } from './output.js';

/** Базовый промпт — тот же, что у ChatAgent в PHP (системный промпт должен совпадать байт в байт) */
const SYSTEM_PROMPT = 'Ты полезный ассистент. Отвечай на русском, по делу.';
const PHP_ONLY = ['tools', 'sandbox', 'test', 'pandoc'];

const USAGE = `
Команды диалога:
  /help, /?        эта справка
  /reset           очистить историю диалога
  /exit, /quit     выход (или Ctrl+D)
  Ctrl+C           во время ответа — прервать ответ; в приглашении — выход

Подкоманды: node cli/locai.js llm [use NAME] | --models | "вопрос"
Подробнее — в README.md`;

async function main() {
    const { flags, args } = parseArgs(process.argv.slice(2));
    const out = process.stdout;
    const tty = Boolean(out.isTTY);
    const dim = (/** @type {string} */ s) => (tty ? `\x1b[2m${s}\x1b[0m` : s);
    /** @type {Record<string, any>} */
    let config = loadConfig();

    if (PHP_ONLY.includes(args[0] ?? '')) {
        process.stderr.write(`«${args[0]}» пока есть только в PHP-версии: php bin/chat.php ${args.join(' ')}\n`);
        return 2;
    }

    const models = new ModelRegistry(config.llm_file, config.config_file);
    if (args[0] === 'llm') {
        return llmCommand(models, args.slice(1));
    }
    config = models.apply(config, typeof flags.model === 'string' ? flags.model : null);
    const client = new Client(config);

    if (flags.models) {
        for (const id of await client.models()) {
            out.write(id + '\n');
        }
        return 0;
    }

    /** @type {object[]} */
    let history = [];
    const printer = thinkingPrinter(out, tty, !flags['no-think']);

    /** @param {string} text */
    const ask = async (text) => {
        history.push({ role: 'user', content: text });
        const controller = new AbortController();
        const onSigint = () => controller.abort();
        process.on('SIGINT', onSigint);
        try {
            const response = await client.stream(
                [{ role: 'system', content: SYSTEM_PROMPT }, ...history],
                printer.onDelta,
                {},
                { signal: controller.signal },
            );
            printer.end();
            history.push(response.toMessage());
            out.write('\n' + dim(formatStats(response)) + '\n');
        } catch (e) {
            history.pop(); // неудачный вопрос не остаётся в истории
            printer.end();
            throw e;
        } finally {
            process.off('SIGINT', onSigint);
        }
    };

    if (args.length > 0) {
        await ask(args.join(' '));
        return 0;
    }

    out.write(`Модель: ${config.llm} (${await client.model()})`
        + (client.proxyShown() ? `, прокси ${client.proxyShown()}` : '')
        + '. /help — справка, /exit — выход\n');
    out.write(dim('[node] Инструменты, память и песочница пока только в php bin/chat.php') + '\n');

    const rl = readline.createInterface({ input: process.stdin, output: out, terminal: tty });
    rl.on('SIGINT', () => rl.close());
    rl.setPrompt('\n> ');
    rl.prompt();
    for await (const raw of rl) {
        const line = raw.trim();
        if (line === '/exit' || line === '/quit') {
            break;
        }
        if (line === '/help' || line === '/?') {
            out.write(USAGE + '\n');
        } else if (line === '/reset') {
            history = [];
            out.write('История очищена\n');
        } else if (line !== '') {
            rl.pause();
            try {
                await ask(line);
            } catch (e) {
                if (!(e instanceof LlmError)) {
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

main().then(
    (code) => process.exit(code),
    (e) => {
        process.stderr.write(`Ошибка: ${e instanceof LlmError ? e.message : (e?.stack ?? e)}\n`);
        process.exit(1);
    },
);
