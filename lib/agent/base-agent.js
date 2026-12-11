// @ts-check
import { Response } from '../llm/response.js';
import { phpJsonLength, len, sub, trim } from '../support/text.js';
import { ToolFailure } from '../tools/failure.js';
import { ChatArchive } from './archive.js';
import { STUB_PREFIX, compact } from './compactor.js';
import { ChatFolder } from './folder.js';

/**
 * @typedef {import('../llm/client.js').Client} Client
 * @typedef {import('../llm/client.js').OnDelta} OnDelta
 * @typedef {import('../tools/runner.js').ToolRunner} ToolRunner
 * @typedef {import('./project-memory.js').ProjectMemory} ProjectMemory
 * @typedef {Record<string, any>} Message
 *   у сообщения пользователя может быть images (AgentImage[]) — уходят модели частями image_url (apiMessages)
 * @typedef {{id: number, url: string, width: number, height: number}} AgentImage  url — data:image/png;base64,…
 * @typedef {(name: string, args: string, result: string, id: string) => void} OnTool
 * @typedef {(text: string) => void} OnNotice
 * @typedef {'system'|'summary'|'user'|'call'|'result'|'answer'} ContextKind
 * @typedef {{kind: ContextKind, id: ?number, tokens: number, label: string, compacted?: boolean}} ContextBlock
 * @typedef {{requests: number, prompt_tokens: number, completion_tokens: number, seconds: number}} ContextTotals
 * @typedef {{window: number, limit: number, used: number, fold_at: number, fold_to: number, chars_per_token: number,
 *   blocks: ContextBlock[], totals: ContextTotals}} ContextMap
 * @typedef {(map: ContextMap) => void} OnContext
 */

/** Сколько токенов оставлять свободными, когда решаем, звать ли ещё инструменты */
const TOOL_RESERVE_TOKENS = 2000;
/** Без сворачивания: при такой занятости контекста картинки прошлых ходов убираются */
const IMAGE_PRESSURE = 0.6;

const TOOLS_HINT = '\nУ тебя есть инструменты. Пути к файлам проекта — относительно корня проекта.\n'
    + 'Если инструмент вернул ошибку (например, файл слишком большой), не повторяй тот же вызов —\n'
    + 'выбери другой подходящий инструмент из доступных. Если результат обрезан — сузь запрос.\n'
    + 'Когда данных достаточно — отвечай, не вызывая инструменты.\n'
    + 'Не пересказывай в ответе содержимое файлов целиком: созданные и изменённые файлы уже лежат на месте.\n'
    + 'В ответе кратко перечисли, какие файлы и что в них изменено.';

/** Подсказка к строке о занятом контексте (N2): модель планирует работу до упора в лимит */
const CONTEXT_HINT = 'После результатов инструментов приходит строка [контекст: занято N% …] — сколько занято до '
    + 'лимита, на котором инструменты закроются и придётся отвечать по уже собранному. Планируй по ней: после '
    + '~70% сохраняй нужное через note, сужай запросы и переходи к итогу.';

/**
 * Строка о занятом контексте — дописывается к последнему результату инструмента перед запросом
 * @param {number} used
 * @param {number} limit
 */
export function contextNote(used, limit) {
    const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 100;
    return `\n\n[контекст: занято ${pct}% (≈${used} из ${limit} токенов)]`;
}

const ARCHIVE_HINT = 'У сообщений диалога есть постоянные номера #N (они видны в сводке начала диалога '
    + 'и в пометках «Убрано из контекста»). Полный текст убранного сообщения — read_chat_message(id), '
    + 'поиск по всем сообщениям сеанса — search_chat(query). Доставай только то, что нужно сейчас.';

/** Сколько символов сообщения отдаёт read_chat_message за раз */
const READ_CHUNK = 6000;

/** @type {Record<'steps'|'context', string>} */
const LIMIT_NOTES = {
    steps: 'Лимит вызовов инструментов на этот вопрос исчерпан, инструменты больше недоступны. '
        + 'Ответь пользователю сейчас по уже собранным данным: что удалось выяснить или сделать, '
        + 'что не получилось и почему.',
    context: 'Контекст почти заполнен, инструменты больше недоступны. Ответь пользователю сейчас '
        + 'по уже собранным данным: что удалось выяснить или сделать, что не получилось и почему.',
};

/**
 * Основа для агентов: системный промпт + история диалога поверх Client
 * и цикл вызова инструментов (модель просит инструмент → выполняем → отдаём результат → снова модель).
 *
 * Системный промпт и список инструментов идут первыми и не меняются между запросами —
 * так Strata может повторно использовать уже обработанное начало контекста (столбец REUSED).
 *
 * Ядро для CLI и GUI: ничего не печатает, о ходе работы сообщает через onDelta / onTool / onNotice.
 * Один вопрос за раз: ask() не вызывать повторно, пока не завершился предыдущий.
 */
export class BaseAgent {
    /**
     * @param {Client} client
     * @param {Record<string, any>} [options] параметры генерации для всех запросов агента
     */
    constructor(client, options = {}) {
        this.client = client;
        this.options = options;
        /** @type {Message[]} история без системного промпта (и без сводки свёрнутого начала) */
        this._history = [];
        /** @type {number[]} номера сообщений истории в архиве — параллельно _history */
        this._ids = [];
        /** @type {?ChatArchive} */
        this._archive = null;
        /** @type {?ChatFolder} сворачивание ранних ходов; null — выключено */
        this._folder = null;
        /** @type {?ChatFolder} сводка свёрнутых шагов текущего хода (дописывается к его вопросу) */
        this._stepFolder = null;
        /** номер вопроса текущего хода в архиве (0 — хода нет) */
        this._turnId = 0;
        /** @type {?OnContext} */
        this._onContext = null;
        /** @type {ContextTotals} запросы к модели за сеанс (с запросами итога сводки) */
        this._totals = { requests: 0, prompt_tokens: 0, completion_tokens: 0, seconds: 0 };
        /** @type {Record<string, string>} свои тексты частей системного промпта (lib/agent/prompts.js) */
        this._prompts = {};
        /** сколько вопросов живут картинки в диалоге (setImageTurns) */
        this._imageTurns = 3;
        /** @type {AgentImage[]} картинки от read_image — уйдут после результатов инструментов */
        this._pendingImages = [];
        /** @type {?OnNotice} */
        this._onNotice = null;
        /** @type {?ToolRunner} */
        this._tools = null;
        this._maxToolSteps = 8;
        /** сообщать модели, сколько контекста занято (contextNote) */
        this._contextNotice = false;
        this._contextTokens = 128000;
        this._contextFill = 0.8;
        /** символов на токен: грубая оценка, уточняется по usage от сервера */
        this._charsPerToken = 3.0;
        /** @type {?ProjectMemory} */
        this._memory = null;
        this._compactChars = 2000;
        this._compactedChars = 0;
        /** @type {?OnTool} */
        this._onTool = null;
        /** @type {?(name: string, args: string, id: string) => void} */
        this._onToolStart = null;
    }

    /**
     * Базовый системный промпт агента (переопределяется наследником).
     * @returns {string}
     */
    systemPrompt() {
        throw new Error('systemPrompt() не определён');
    }

    /**
     * Подключить инструменты. maxSteps — сколько раундов вызовов на один вопрос; 0 — без лимита
     * (тогда инструменты закрывает только лимит контекста).
     * @param {?ToolRunner} tools
     * @param {number} [maxSteps]
     */
    useTools(tools, maxSteps = 8) {
        this._tools = tools;
        this._maxToolSteps = maxSteps;
        this._registerAgentTools();
        return this;
    }

    /**
     * Сжатие контекста: результаты инструментов длиннее chars заменяются пометкой (ContextCompactor).
     * Со сворачиванием (setFolding) — только когда контекст дошёл до порога, и не в последних шагах хода;
     * без него — как только модель увидела результат (один шаг). 0 — не сжимать.
     * @param {number} chars
     */
    setCompaction(chars) {
        this._compactChars = Math.max(0, Math.trunc(chars));
        this._registerAgentTools();
        return this;
    }

    /** Сколько символов контекста освободило сжатие за последний вопрос */
    compactedChars() {
        return this._compactedChars;
    }

    /**
     * Сжатие по порогу (_shrink): когда контекст больше at от лимита — сначала большие результаты пометками,
     * потом старые ходы партией в сводку, потом шаги текущего хода, пока не останется около to. keepTurns
     * последних ходов (с текущим) не сворачиваются целиком; в текущем ходе остаются вопрос и keepSteps
     * последних шагов. До порога ничего не убирается: модель видит свои результаты целиком.
     * useLlm — итог сводки пишет модель (один запрос на партию), иначе в сводке только заметки и ход
     * по номерам. at <= 0 — выключено (тогда сжатие — после каждого шага, как раньше).
     * @param {number} at
     * @param {number} [to]
     * @param {number} [keepTurns]
     * @param {boolean} [useLlm]
     * @param {number} [keepSteps]
     */
    setFolding(at, to = 0.4, keepTurns = 1, useLlm = true, keepSteps = 4) {
        this._folder = at > 0 ? new ChatFolder(at, to, keepTurns, useLlm, keepSteps) : null;
        this._stepFolder = null;
        if (this._folder !== null && this._prompts.summarize !== undefined) this._folder.prompt = this._prompts.summarize;
        this._registerAgentTools();
        return this;
    }

    /**
     * Обработчик сообщений о контексте: (text) — например «свёрнуто #1–#40».
     * @param {?OnNotice} callback
     */
    onNotice(callback) {
        this._onNotice = callback;
        return this;
    }

    /**
     * Обработчик «контекст изменился»: перед каждым запросом к модели и после ответа — карта контекста
     * (contextMap) для окна.
     * @param {?OnContext} callback
     */
    onContext(callback) {
        this._onContext = callback;
        return this;
    }

    archive() {
        return (this._archive ??= new ChatArchive());
    }

    /**
     * Инструменты самого агента: note (заметка), read_chat_message и search_chat (архив сообщений).
     * Заметка живёт в аргументах её вызова в истории — их сжатие не трогает.
     */
    _registerAgentTools() {
        if (this._tools === null) {
            return;
        }
        this._tools.addHandler('agent.read_message', (v) => this._readMessage(Math.trunc(Number(v.id ?? 0)), Math.trunc(Number(v.offset ?? 0))), ARCHIVE_HINT, 'archive');
        this._tools.addHandler('agent.search_chat', (v) => this._searchChat(String(v.query ?? '')), ARCHIVE_HINT, 'archive');
        const hint = this._compactChars > 0 && this._folder !== null
            ? 'Пока контекст свободен, результаты инструментов остаются в нём целиком. Когда он заполнится до '
                + `${Math.round(this._folder.at() * 100)}% лимита, большие результаты (длиннее ${this._compactChars} `
                + 'символов), кроме последних шагов, убираются, а ранние шаги сворачиваются в сводку. Поэтому, '
                + 'прочитав документацию или большой файл, сохрани через note только то, что понадобится дальше: '
                + 'конкретные факты, имена, пути, строки, решения — коротко, без пересказа.'
            : this._compactChars > 0
                ? `Большие результаты инструментов (длиннее ${this._compactChars} символов) ты видишь только на `
                    + 'следующем шаге — потом они убираются из контекста. Поэтому, прочитав документацию или большой '
                    + 'файл, сразу сохрани через note только то, что понадобится дальше: конкретные факты, имена, '
                    + 'пути, строки, решения — коротко, без пересказа. Остальное отбрось.'
                : 'Важные факты из прочитанного можно сохранить через note — коротко, только нужное дальше.';
        this._tools.addHandler('agent.note', (v) => 'Заметка сохранена (' + len(String(v.text ?? '')) + ' симв.).', hint);
    }

    /**
     * Сообщать модели, сколько контекста занято: строка contextNote() дописывается к последнему результату
     * инструмента перед следующим запросом (это ещё не отправленная часть истории — начало контекста не
     * меняется), в системном промпте — постоянная подсказка CONTEXT_HINT.
     * @param {boolean} on
     */
    setContextNotice(on) {
        this._contextNotice = on;
        return this;
    }

    /**
     * Окно модели и доля, после которой инструменты больше не вызываются.
     * @param {number} tokens
     * @param {number} [fill]
     */
    setContext(tokens, fill = 0.8) {
        this._contextTokens = tokens;
        this._contextFill = fill;
        return this;
    }

    /**
     * Память проекта (ProjectMemory.load()) — дописывается к системному промпту.
     * Блок постоянен между запросами, поэтому начало контекста по-прежнему переиспользуется сервером.
     * @param {?ProjectMemory} memory
     */
    useMemory(memory) {
        this._memory = memory;
        return this;
    }

    /**
     * Обработчик для логов: (name, argsJson, result, id) после каждого вызова инструмента.
     * @param {?OnTool} callback
     */
    onTool(callback) {
        this._onTool = callback;
        return this;
    }

    /**
     * Обработчик «инструмент запрошен» — до запуска (окно показывает шаг сразу, итог — по onTool с тем же id).
     * @param {?(name: string, args: string, id: string) => void} callback
     */
    onToolStart(callback) {
        this._onToolStart = callback;
        return this;
    }

    /**
     * Отправить сообщение пользователя и получить итоговый ответ (после всех вызовов инструментов).
     * С onDelta — потоково (см. Client.stream), без — ответ целиком.
     * signal — отмена: текущий ответ модели прерывается (finishReason 'stopped'), инструменты больше не вызываются.
     * @param {string} text
     * @param {?OnDelta} [onDelta]
     * @param {{signal?: AbortSignal, images?: AgentImage[]}} [control]
     *   images — картинки к вопросу: живут в диалоге imageTurns ходов (setImageTurns), потом и при нехватке
     *   контекста — только текст вопроса (отметки о картинках в нём — lib/agent/vision.js)
     * @returns {Promise<Response>}
     */
    async ask(text, onDelta = null, control = {}) {
        const images = control.images ?? [];
        this._bakeSteps(); // сводка шагов прошлого хода — навсегда в текст его вопроса
        const markId = this._push({ role: 'user', content: text, ...(images.length > 0 ? { images: [...images] } : {}) });
        this._turnId = markId;
        this._compactedChars = 0;
        this._pendingImages = [];

        try {
            for (let step = 0; ; step++) {
                if (this._folder === null) {
                    // Без порога: результаты, которые модель уже видела и на которые ответила, — из контекста сразу
                    const [history, removed] = compact(this._history, this._compactChars, this._ids);
                    this._history = history;
                    this._compactedChars += removed;
                }
                // Картинки старых ходов (и все, кроме этого хода, если контекст близок к сворачиванию) — отметками
                this._dropImages();
                // Порог: сжатие увиденных результатов, ранние ходы и шаги этого хода — в сводку
                if (this._folder !== null && this.contextUsed() > this._folder.at() * this.contextLimit()) {
                    await this._shrink();
                }

                // Лимит: шагов или контекста. Тогда последний запрос — без инструментов и с объяснением
                /** @type {?('steps'|'context')} */
                let limit = null;
                if (this._tools !== null && step > 0) {
                    if (this._maxToolSteps > 0 && step >= this._maxToolSteps) {
                        limit = 'steps';
                    } else if (this._remainingTokens() <= TOOL_RESERVE_TOKENS) {
                        limit = 'context';
                    }
                }
                const withTools = this._tools !== null && limit === null;
                if (withTools && step > 0 && this._contextNotice) {
                    this._noteContext();
                }

                const options = { ...this.options };
                if (withTools && this._tools !== null) {
                    options.tools = this._tools.apiTools();
                }
                const messages = this.messages();
                if (limit !== null) {
                    // только для этого запроса, в историю не пишем
                    messages.push({ role: 'user', content: LIMIT_NOTES[limit] });
                }

                this._emitContext();
                const request = apiMessages(messages); // картинки — частями image_url
                let response = onDelta !== null
                    ? await this.client.stream(request, onDelta, options, control)
                    : await this.client.chat(request, options, control);
                this._count(response);
                this._calibrate(messages, options, response);

                const stopped = response.finishReason === 'stopped';
                if (!withTools || !response.hasToolCalls() || stopped) {
                    if (limit !== null) {
                        response = guardLimitAnswer(response, limit);
                    }
                    // без tool_calls: инструменты не предлагались — значит и выполнять нечего
                    this._push({ role: 'assistant', content: response.content });
                    this._emitContext();
                    return response;
                }

                this._push(response.toMessage());
                for (const call of response.toolCalls) {
                    this._push(await this._runTool(call));
                }
                // read_image: картинки — следующим сообщением (в результате инструмента картинку не передать)
                if (this._pendingImages.length > 0) {
                    const shown = this._pendingImages.splice(0);
                    this._push({
                        role: 'user',
                        content: shown.map((img) => `[Картинка #${img.id} по запросу read_image]`).join('\n'),
                        images: shown,
                        synthetic: true,
                    });
                }
            }
        } catch (e) {
            this._rollback(markId); // неудачный вопрос из истории убираем целиком
            throw e;
        }
    }

    /** Дописать строку о занятом контексте к последнему результату инструмента (ещё не отправленному) */
    _noteContext() {
        const last = this._history.at(-1);
        if (last?.role !== 'tool' || typeof last.content !== 'string') {
            return;
        }
        last.content += contextNote(this.contextUsed(), this.contextLimit());
    }

    /**
     * Добавить сообщение в историю и архив; вернуть его номер.
     * @param {Message} message
     */
    _push(message) {
        const id = this.archive().add(withoutImages(message)); // в архиве — без картинок (они в БД окна)
        this._history.push(message);
        this._ids.push(id);
        return id;
    }

    /**
     * Убрать из истории и архива всё начиная с сообщения fromId.
     * @param {number} fromId
     */
    _rollback(fromId) {
        const i = this._ids.findIndex((id) => id >= fromId);
        if (i !== -1) {
            this._history.splice(i);
            this._ids.splice(i);
        }
        this.archive().truncate(fromId);
        if (this._turnId >= fromId) {
            // ход откатан целиком — и его свёрнутые шаги
            this._turnId = 0;
            this._stepFolder = null;
        }
        this._emitContext();
    }

    /**
     * Порог пройден: освободить контекст до folder.to() от лимита. По ступеням, каждая — только если
     * предыдущей не хватило: 1) большие результаты, которые модель уже видела, — пометками (кроме последних
     * шагов хода); 2) старые ходы — в сводку начала диалога; 3) ранние шаги текущего хода — в сводку шагов.
     */
    async _shrink() {
        const folder = /** @type {ChatFolder} */ (this._folder);
        const target = folder.to() * this.contextLimit();
        if (this._compactChars > 0) {
            const before = this.contextUsed();
            const [history, removed, count] = compact(this._history, this._compactChars, this._ids, this._protectedFrom());
            if (count > 0) {
                this._history = history;
                this._compactedChars += removed;
                this._notice(`убрано из контекста больших результатов и аргументов: ${count} (−${removed} симв.); `
                    + `контекст ~${Math.trunc(before)} → ~${Math.trunc(this.contextUsed())} ток.`);
            }
        }
        if (this.contextUsed() > target) {
            await this._fold();
        }
        if (this.contextUsed() > target) {
            await this._foldSteps();
        }
    }

    /**
     * Индекс в истории, с которого ничего не трогается: последние keepSteps шагов текущего хода
     * (шагов меньше — весь ход после вопроса).
     */
    _protectedFrom() {
        const q = this._ids.indexOf(this._turnId);
        if (q === -1) {
            return this._history.length;
        }
        const steps = ChatFolder.stepStarts(this._history, q);
        const keep = /** @type {ChatFolder} */ (this._folder).keepSteps();
        return steps.length > keep ? steps[steps.length - keep] : q;
    }

    /**
     * Свернуть ранние шаги текущего хода: от первого шага после вопроса — партией, пока оценка контекста
     * не опустится до to от лимита; последние keepSteps шагов не трогаем. Сводка шагов дописывается к вопросу
     * хода (messages()), до конца хода её обновляют следующие партии.
     */
    async _foldSteps() {
        const folder = /** @type {ChatFolder} */ (this._folder);
        const q = this._ids.indexOf(this._turnId);
        if (q === -1) {
            return;
        }
        const steps = ChatFolder.stepStarts(this._history, q);
        const foldable = steps.length - folder.keepSteps();
        if (foldable <= 0) {
            return;
        }
        const start = q + 1;
        const target = folder.to() * this.contextLimit();
        const used = this.contextUsed();
        let cut = start;
        for (let t = 1; t <= foldable; t++) {
            cut = steps[t];
            const removedTokens = chars(this._history.slice(start, cut), []) / this._charsPerToken;
            if (used - removedTokens <= target) {
                break;
            }
        }
        if (cut <= start) {
            return;
        }
        const batch = this._history.slice(start, cut);
        const batchIds = this._ids.slice(start, cut);
        this._stepFolder ??= folder.forSteps();
        const error = await this._stepFolder.absorb(batch, batchIds, this.archive(), this._summarizer());
        this._history.splice(start, cut - start);
        this._ids.splice(start, cut - start);
        this._notice(`свёрнуты шаги этого хода #${batchIds[0]}–#${batchIds[batchIds.length - 1]} (${batchIds.length} сообщ.) `
            + `в сводку; контекст ~${Math.trunc(used)} → ~${Math.trunc(this.contextUsed())} ток.`);
        if (error !== null) {
            this._notice('итог сводки шагов моделью не составлен (' + sub(error, 0, 200) + ') — в сводке только заметки и ход');
        }
    }

    /**
     * Ход закончился (начинается новый): сводка его свёрнутых шагов становится частью текста его вопроса
     * в истории (ровно то, что уже уходило модели, — начало контекста не меняется). Заметки сводки
     * помечаются у вопроса (foldedNotes), чтобы при сворачивании хода они попали в заметки общей сводки.
     */
    _bakeSteps() {
        const steps = this._stepFolder;
        this._stepFolder = null;
        if (steps === null || !steps.hasSummary()) {
            return;
        }
        const i = this._ids.indexOf(this._turnId);
        if (i === -1) {
            return;
        }
        const m = this._history[i];
        this._history[i] = { ...m, content: withSteps(String(m.content ?? ''), steps), foldedNotes: steps.notes() };
    }

    /** Запрос итога сводки к модели (или null, если итог пишет не модель) */
    _summarizer() {
        const folder = /** @type {ChatFolder} */ (this._folder);
        return folder.useLlm()
            ? async (/** @type {string} */ prompt) => {
                const response = await this.client.chat([{ role: 'user', content: prompt }], this.options);
                this._count(response);
                return response.content;
            }
            : null;
    }

    /**
     * Учесть запрос к модели в итогах сеанса
     * @param {Response} response
     */
    _count(response) {
        this._totals.requests++;
        this._totals.prompt_tokens += Math.trunc(Number(response.usage?.prompt_tokens ?? 0));
        this._totals.completion_tokens += Math.trunc(Number(response.usage?.completion_tokens ?? 0));
        this._totals.seconds += Number(response.seconds ?? 0);
    }

    _emitContext() {
        if (this._onContext !== null) {
            this._onContext(this.contextMap());
        }
    }

    /**
     * Карта контекста для окна: что модель увидит в следующем запросе, блоками по порядку — системный промпт
     * с инструментами, сводка, сообщения истории (номер #N, роль, оценка токенов), сводка шагов хода.
     * @returns {ContextMap}
     */
    contextMap() {
        const cpt = this._charsPerToken;
        const tools = this._tools?.apiTools() ?? [];
        const messages = this.messages();
        const tok = (/** @type {number} */ n) => Math.max(1, Math.round(n / cpt));
        /** @type {ContextBlock[]} */
        const blocks = [{
            kind: 'system', id: null, label: 'Системный промпт и инструменты',
            tokens: tok(phpJsonLength(messages[0]) + phpJsonLength(tools)),
        }];
        const summary = this._folder?.message() ?? null;
        if (summary !== null) {
            const [a, b] = /** @type {ChatFolder} */ (this._folder).range();
            blocks.push({ kind: 'summary', id: null, label: `Сводка начала диалога #${a}–#${b}`, tokens: tok(phpJsonLength(summary)) });
        }
        /** @type {Map<string, string>} id вызова → имя инструмента */
        const names = new Map();
        for (const m of this._history) {
            for (const c of m.tool_calls ?? []) names.set(String(c.id ?? ''), String(c.function?.name ?? '?'));
        }
        const steps = this._stepFolder?.text() ?? null;
        this._history.forEach((m, i) => {
            const id = this._ids[i] ?? null;
            const images = imageTokens([m]);
            const size = phpJsonLength(plain(m));
            if (m.role === 'user' && !m.synthetic) {
                blocks.push({ kind: 'user', id, label: `#${id} вопрос`, tokens: tok(size) + images });
                if (steps !== null && id === this._turnId) {
                    const [a, b] = /** @type {ChatFolder} */ (this._stepFolder).range();
                    blocks.push({ kind: 'summary', id: null, label: `Сводка шагов #${a}–#${b}`, tokens: tok(len(steps) + 2) });
                }
            } else if (m.role === 'user') {
                blocks.push({ kind: 'result', id, label: `#${id} картинка`, tokens: tok(size) + images });
            } else if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
                const what = m.tool_calls.map((/** @type {any} */ c) => String(c.function?.name ?? '?')).join(', ');
                blocks.push({ kind: 'call', id, label: `#${id} вызов ${what}`, tokens: tok(size) });
            } else if (m.role === 'assistant') {
                blocks.push({ kind: 'answer', id, label: `#${id} ответ`, tokens: tok(size) });
            } else {
                const content = String(m.content ?? '');
                const compacted = content.startsWith(STUB_PREFIX);
                blocks.push({
                    kind: 'result', id, label: `#${id} ${names.get(String(m.tool_call_id ?? '')) ?? '?'}${compacted ? ' (пометка)' : ''}`,
                    tokens: tok(size), compacted,
                });
            }
        });
        const fold = this._folder;
        return {
            window: this._contextTokens,
            limit: this.contextLimit(),
            used: this.contextUsed(),
            fold_at: fold?.at() ?? 0,
            fold_to: fold?.to() ?? 0,
            chars_per_token: Math.round(cpt * 100) / 100,
            blocks,
            totals: { ...this._totals, seconds: Math.round(this._totals.seconds * 10) / 10 },
        };
    }

    /**
     * Свернуть ранние ходы: партию с начала истории — в сводку (ChatFolder).
     * Сворачиваем по ходу, пока оценка контекста не опустится до to от лимита; последние ходы не трогаем.
     */
    async _fold() {
        const folder = /** @type {ChatFolder} */ (this._folder);
        const starts = ChatFolder.turnStarts(this._history);
        const foldable = starts.length - folder.keepTurns();
        if (foldable <= 0) {
            return;
        }
        const target = folder.to() * this.contextLimit();
        const used = this.contextUsed();
        let cut = 0;
        for (let t = 1; t <= foldable; t++) {
            cut = starts[t];
            const removedTokens = chars(this._history.slice(0, cut), []) / this._charsPerToken;
            if (used - removedTokens <= target) {
                break;
            }
        }
        if (cut <= 0) {
            return;
        }

        const batch = this._history.slice(0, cut);
        const batchIds = this._ids.slice(0, cut);
        const error = await folder.absorb(batch, batchIds, this.archive(), this._summarizer());

        this._history = this._history.slice(cut);
        this._ids = this._ids.slice(cut);
        this._notice(`свёрнуто #${batchIds[0]}–#${batchIds[batchIds.length - 1]} (${batchIds.length} сообщ.) в сводку; `
            + `контекст ~${Math.trunc(used)} → ~${Math.trunc(this.contextUsed())} ток.`);
        if (error !== null) {
            this._notice('итог сводки моделью не составлен (' + sub(error, 0, 200) + ') — в сводке только заметки и ход');
        }
    }

    /**
     * @param {number} id
     * @param {number} offset
     */
    _readMessage(id, offset) {
        const text = this.archive().render(id);
        if (text === null) {
            throw new ToolFailure(`Сообщения #${id} нет. Номера видны в сводке и пометках; поиск — search_chat`);
        }
        const total = len(text);
        offset = Math.max(0, offset);
        let chunk = sub(text, offset, READ_CHUNK);
        const end = offset + len(chunk);
        if (end < total) {
            chunk += `\n\n[ещё ${total - end} симв.: read_chat_message(id=${id}, offset=${end})]`;
        }
        return chunk;
    }

    /** @param {string} query */
    _searchChat(query) {
        const hits = this.archive().search(query);
        if (hits.size === 0) {
            return `Ничего не найдено по «${query}» (поиск подстроки без учёта регистра).`;
        }
        return [...hits].map(([id, snippet]) => `#${id}: ${snippet}`).join('\n') + '\n\nПолный текст — read_chat_message(id).';
    }

    /** @param {string} text */
    _notice(text) {
        this._onNotice?.(text);
    }

    /**
     * @param {any} call
     * @returns {Promise<Message>}
     */
    async _runTool(call) {
        const name = String(call.function?.name ?? '');
        const raw = call.function?.arguments ?? '';
        const args = typeof raw === 'string' ? raw : JSON.stringify(raw);
        const id = String(call.id ?? '');
        this._onToolStart?.(name, args, id);

        const budgetChars = Math.trunc((this._remainingTokens() - TOOL_RESERVE_TOKENS) * this._charsPerToken);
        const result = budgetChars > 100 && this._tools !== null
            ? await this._tools.run(name, args, budgetChars)
            : 'Контекст почти заполнен — инструменты больше недоступны. Ответь по уже собранным данным.';

        this._onTool?.(name, args, result, id);
        return { role: 'tool', tool_call_id: id, content: result };
    }

    /**
     * Полный список сообщений для API.
     * @returns {Message[]}
     */
    messages() {
        const p = this._prompts;
        let system = this._memory !== null
            ? this._memory.appendTo(this.systemPrompt(), p.memory_header, p.memory_footer)
            : this.systemPrompt();
        if (this._tools !== null) {
            system += p.tools !== undefined ? '\n' + p.tools : TOOLS_HINT;
            if (this._contextNotice) {
                system += '\n' + (p.context ?? CONTEXT_HINT);
            }
            const hints = this._tools.hints();
            if (hints !== '') {
                system += '\n' + hints;
            }
        }
        const summary = this._folder?.message() ?? null;
        // сводка свёрнутых шагов текущего хода — продолжением его вопроса (роли в истории чередуются)
        const steps = this._stepFolder?.hasSummary() ? this._stepFolder : null;
        const q = steps !== null ? this._ids.indexOf(this._turnId) : -1;
        const history = q === -1 ? this._history
            : this._history.map((m, i) => (i === q ? { ...m, content: withSteps(String(m.content ?? ''), /** @type {ChatFolder} */ (steps)) } : m));
        return [{ role: 'system', content: system }, ...(summary !== null ? [summary] : []), ...history];
    }

    /**
     * Свои тексты частей системного промпта и промпта сжатия (ключи — lib/agent/prompts.js); подсказки инструментов
     * заменяет ToolRunner.setPrompts. Без своих текстов промпт прежний байт в байт.
     * @param {Record<string, string>} prompts
     */
    setPrompts(prompts) {
        this._prompts = { ...prompts };
        if (this._folder !== null && this._prompts.summarize !== undefined) this._folder.prompt = this._prompts.summarize;
        return this;
    }

    /** Оценка занятого контекста в токенах (сообщения + описание инструментов) */
    contextUsed() {
        const tools = this._tools?.apiTools() ?? [];
        const messages = this.messages();
        return Math.ceil(chars(messages, tools) / this._charsPerToken) + imageTokens(messages);
    }

    /**
     * Отладка: всё, что модель увидит в следующем запросе, — как есть (системный промпт, сводка, история с
     * пометками сжатия, картинки — без base64), описание инструментов, оценка контекста и архив сообщений сеанса.
     */
    debugDump() {
        const messages = this.messages();
        const tools = this._tools?.apiTools() ?? [];
        /** @type {Record<number, Message>} */
        const archive = {};
        const a = this.archive();
        for (let id = 1, left = a.count(); left > 0 && id < 100000; id++) {
            const m = a.get(id);
            if (m !== null) {
                archive[id] = m;
                left--;
            }
        }
        return {
            context: {
                used_tokens: this.contextUsed(),
                limit_tokens: this.contextLimit(),
                image_tokens: imageTokens(messages),
                chars_per_token: Math.round(this._charsPerToken * 100) / 100,
                compacted_chars_last_answer: this._compactedChars,
                image_turns: this._imageTurns,
                max_tool_steps: this._maxToolSteps,
            },
            request: {
                ...this.options,
                messages: apiMessages(messages).map(hideImageData),
                tools,
            },
            history_ids: [...this._ids],
            summary: this._folder?.message()?.content ?? null,
            steps_summary: this._stepFolder?.text() ?? null,
            archive,
        };
    }

    /**
     * Сколько ходов (вопросов) картинка остаётся в диалоге: 1 — только в своём ходе
     * @param {number} turns
     */
    setImageTurns(turns) {
        this._imageTurns = Math.max(1, Math.trunc(turns));
        return this;
    }

    /**
     * Картинка для модели — следующим сообщением после результатов инструментов (read_image)
     * @param {AgentImage} image
     */
    attachImage(image) {
        this._pendingImages.push(image);
    }

    /**
     * Убрать картинки из диалога, оставив текст (отметки): старше imageTurns вопросов; если контекст близок к
     * сворачиванию — все, кроме картинок текущего хода. Возвращает, сколько убрано.
     */
    _dropImages() {
        const questions = [];
        for (let i = 0; i < this._history.length; i++) {
            const m = this._history[i];
            if (m.role === 'user' && !m.synthetic) questions.push(i);
        }
        if (questions.length === 0) return 0;
        let keepFrom = questions[Math.max(0, questions.length - this._imageTurns)];
        const threshold = (this._folder?.at() ?? IMAGE_PRESSURE) * this.contextLimit();
        if (this.contextUsed() > threshold) keepFrom = /** @type {number} */ (questions.at(-1));
        let dropped = 0;
        for (let i = 0; i < keepFrom; i++) {
            const m = this._history[i];
            if (m.images) {
                dropped += m.images.length;
                delete m.images;
            }
        }
        return dropped;
    }

    contextLimit() {
        return Math.trunc(this._contextTokens * this._contextFill);
    }

    _remainingTokens() {
        return this.contextLimit() - this.contextUsed();
    }

    /**
     * Если сервер прислал usage — уточняем, сколько символов приходится на токен.
     * @param {Message[]} messages
     * @param {Record<string, any>} options
     * @param {Response} response
     */
    _calibrate(messages, options, response) {
        // токены картинок — по оценке, остальное калибруем по тексту
        const prompt = Math.trunc(Number(response.usage.prompt_tokens ?? 0)) - imageTokens(messages);
        if (prompt > 100) {
            const ratio = chars(messages, options.tools ?? []) / prompt;
            this._charsPerToken = Math.max(1.5, Math.min(6.0, ratio));
        }
    }

    /** История без системного промпта (копия) */
    history() {
        return structuredClone(this._history);
    }

    /**
     * Восстановить историю диалога (GUI: переписка из БД после перезапуска). Берутся только тексты user/assistant —
     * вызовы инструментов прошлых сеансов не хранятся; номера #N в архиве назначаются заново.
     * @param {{role: string, content: string}[]} messages
     */
    restoreHistory(messages) {
        this.reset();
        for (const m of messages) {
            if ((m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string') {
                this._push({ role: m.role, content: m.content });
            }
        }
        return this;
    }

    reset() {
        this._history = [];
        this._ids = [];
        this.archive().clear();
        this._folder?.reset();
        this._stepFolder = null;
        this._turnId = 0;
    }
}

/**
 * Размер запроса в символах — как в PHP (json_encode без экранирования юникода), для оценки токенов.
 * @param {Message[]} messages
 * @param {unknown[]} tools
 */
function chars(messages, tools) {
    return phpJsonLength([messages.map(withoutImages), tools]);
}

/**
 * Сообщение без служебных полей окна и агента (картинки, synthetic, foldedNotes) — так оно уходит модели
 * @param {Message} m
 */
function withoutImages(m) {
    if (!m.images && !m.synthetic && !m.foldedNotes) return m;
    const { images: _i, synthetic: _s, foldedNotes: _n, ...rest } = m;
    return rest;
}

/** То же для оценки размера (картинки считаются отдельно — imageTokens) */
const plain = withoutImages;

/**
 * Текст вопроса хода со сводкой его свёрнутых шагов
 * @param {string} question
 * @param {ChatFolder} steps
 */
function withSteps(question, steps) {
    return question + '\n\n' + steps.text();
}

/**
 * Для отладочной выгрузки: data:-URL картинки → короткая пометка с размером
 * @param {Message} m
 */
function hideImageData(m) {
    if (!Array.isArray(m.content)) return m;
    return {
        ...m,
        content: m.content.map((/** @type {any} */ c) => (c.type === 'image_url'
            ? { type: 'image_url', image_url: { url: `${String(c.image_url?.url ?? '').slice(0, 30)}… (${String(c.image_url?.url ?? '').length} симв.)` } }
            : c)),
    };
}

/**
 * Сообщения для API: картинки — частями image_url рядом с текстом, служебные поля — прочь
 * @param {Message[]} messages
 */
export function apiMessages(messages) {
    return messages.map((m) => {
        const clean = withoutImages(m);
        if (!m.images || m.images.length === 0) return clean;
        return {
            ...clean,
            content: [
                { type: 'text', text: String(m.content ?? '') },
                ...m.images.map((/** @type {AgentImage} */ img) => ({ type: 'image_url', image_url: { url: img.url } })),
            ],
        };
    });
}

/**
 * Оценка токенов картинки — как у Qwen-VL: квадрат 28×28 пикселей ≈ токен (+2 служебных)
 * @param {Message[]} messages
 */
export function imageTokens(messages) {
    let n = 0;
    for (const m of messages) {
        for (const img of m.images ?? []) n += Math.ceil(img.width / 28) * Math.ceil(img.height / 28) + 2;
    }
    return n;
}

/**
 * Ответ после исчерпания лимита. Если модель всё равно пытается вызвать инструмент
 * (Qwen пишет его текстом: <tool_call><function=...>), это не ответ — честно сообщаем пользователю.
 * @param {Response} response
 * @param {'steps'|'context'} limit
 */
export function guardLimitAnswer(response, limit) {
    const content = response.content;
    const attempted = response.hasToolCalls() || /<tool_call>|<function=/.test(content);
    if (!attempted) {
        return response;
    }
    const m = /<function=([\w.-]+)/.exec(content);
    const name = m?.[1] ?? (response.toolCalls[0]?.function?.name ?? '?');
    const clean = trim(content.replace(/<tool_call>[\s\S]*?(<\/tool_call>|$)/g, ''));
    const why = limit === 'steps' ? 'исчерпан лимит вызовов инструментов' : 'контекст почти заполнен';
    const note = `[Модель не дала итоговый ответ: ${why}. Она пыталась вызвать ещё «${name}».]`;
    return new Response({
        content: clean !== '' ? clean + '\n\n' + note : note,
        reasoning: response.reasoning,
        finishReason: 'tool_limit',
        toolCalls: [],
        usage: response.usage,
        seconds: response.seconds,
    });
}

export { ARCHIVE_HINT, CONTEXT_HINT, LIMIT_NOTES, TOOLS_HINT };
