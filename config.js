// Общие настройки агента (Node.js). Пока PHP-версия жива, config.php остаётся рядом;
// значения здесь должны совпадать с ним.
// Модели (адреса, ключи, параметры) — в storage/llm.json, выбранная — в storage/config.json.
// Переменные LOCAI_BASE_URL / LOCAI_MODEL / LOCAI_API_KEY / LOCAI_PROXY переопределяют поля выбранной модели.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Корень проекта агента (где лежат storage/, docker/) */
export const ROOT = path.dirname(fileURLToPath(import.meta.url));
const storage = (/** @type {string} */ name) => path.join(ROOT, 'storage', name);

/**
 * Свежая копия настроек: вызывающий может её менять (ModelRegistry.apply, флаги CLI).
 * tools_root читается в момент вызова — из LOCAI_TOOLS_ROOT или текущей папки.
 */
export function loadConfig() {
    return {
        llm_file: storage('llm.json'),
        config_file: storage('config.json'),

        // Таймауты по умолчанию, секунды (модель в llm.json может задать свои timeout/connect_timeout).
        // Генерация на MoE с выгрузкой в RAM бывает долгой.
        connect_timeout: 5,
        timeout: 600,

        // Контекст: окно модели по умолчанию (context_tokens в llm.json важнее)
        // и доля, после которой инструменты больше не вызываются
        context_tokens: 128000,
        context_fill: 0.8,

        // SOCKS5-прокси для запросов к модели: 'socks5h://[user:pass@]host:port' или 'host:port';
        // '' — напрямую. proxy модели в llm.json важнее, LOCAI_PROXY — важнее всех.
        proxy: '',

        // Инструменты
        tools_file: storage('tool.json'),
        tools_root: process.env.LOCAI_TOOLS_ROOT || process.cwd(),
        tool_timeout: 20,
        max_tool_steps: 64,
        compact_tool_chars: 2000,
        chat_fold_at: 0.6,
        chat_fold_to: 0.3,
        chat_keep_turns: 2,
        chat_fold_llm: true,
        allowed_commands: ['rg', 'cat', 'head', 'tail', 'wc', 'ls', 'file'],

        // Память проекта
        memory_file: 'MEMORY.md',
        memory_max_bytes: 32768,
        memory_edit_files: ['MEMORY.md', 'ISSUE.md', 'JOURNAL.md', 'INTERNALS.md'],

        // Песочницы в Docker
        docker_file: storage('docker.json'),
        sandbox_dir: storage('sandboxes'),

        // Тесты агента
        tests_file: storage('tests.json'),
        test_results_dir: storage('test-results'),

        // Конвертация документов (pandoc_convert)
        pandoc: {
            mode: 'docker',
            bin: 'pandoc',
            css: storage('pandoc.css'),
            pdf_engine: 'weasyprint',
            timeout: 60,
            max_files: 10,
        },
    };
}
