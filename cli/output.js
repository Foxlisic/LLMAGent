// @ts-check
// Вывод консольной версии: разбор аргументов, размышления тусклым цветом, строка статистики.

/**
 * --flag / --flag=value → flags, остальное → args (как в bin/chat.php).
 * @param {string[]} argv
 * @returns {{flags: Record<string, string|true>, args: string[]}}
 */
export function parseArgs(argv) {
    /** @type {Record<string, string|true>} */
    const flags = {};
    const args = [];
    for (const a of argv) {
        const m = /^--([a-z-]+)(?:=(.*))?$/s.exec(a);
        if (m) {
            flags[m[1]] = m[2] ?? true;
        } else {
            args.push(a);
        }
    }
    return { flags, args };
}

/**
 * Печать потока: размышления — тусклым (в терминале) или с пометкой [думает], ответ — обычным.
 * @param {NodeJS.WritableStream} out
 * @param {boolean} tty
 * @param {boolean} showThinking
 */
export function thinkingPrinter(out, tty, showThinking) {
    let inThinking = false;
    const end = () => {
        if (inThinking) {
            out.write(tty ? '\x1b[0m\n' : '\n');
            inThinking = false;
        }
    };
    /** @type {(content: string, reasoning: string) => void} */
    const onDelta = (content, reasoning) => {
        if (reasoning !== '' && showThinking) {
            if (!inThinking) {
                out.write(tty ? '\x1b[2m' : '[думает] ');
                inThinking = true;
            }
            out.write(reasoning);
        }
        if (content !== '') {
            end();
            out.write(content);
        }
    };
    return { onDelta, end };
}

/**
 * [12.3 с · finish: stop · токены: 120 → 45 · 3.7 ток/с · контекст ~N / M · сжато −K симв.]
 * @param {import('../lib/llm/response.js').Response} r
 * @param {?number} [used]
 * @param {?number} [limit]
 * @param {number} [compacted]
 */
export function formatStats(r, used = null, limit = null, compacted = 0) {
    const parts = [`${r.seconds.toFixed(1)} с`, `finish: ${r.finishReason ?? '—'}`];
    if (r.usage.completion_tokens !== undefined) {
        parts.push(`токены: ${r.usage.prompt_tokens} → ${r.usage.completion_tokens}`);
        if (r.seconds > 0) {
            parts.push(`${(r.usage.completion_tokens / r.seconds).toFixed(1)} ток/с`);
        }
    }
    if (used !== null && limit !== null) {
        parts.push(`контекст ~${used} / ${limit}`);
    }
    if (compacted > 0) {
        parts.push(`сжато −${compacted} симв.`);
    }
    return '[' + parts.join(' · ') + ']';
}
