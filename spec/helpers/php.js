// Запуск PHP-версии для сверки результатов (пока PHP жива). Нет php — тесты сверки пропускаются.
import { execFileSync } from 'node:child_process';
import { ROOT } from '../../config.js';
import { commandExists } from '../../lib/support/process.js';

export const HAS_PHP = commandExists('php');

/**
 * Выполнить PHP-код с подключённым bootstrap.php ($config доступен), вернуть разобранный JSON из stdout.
 * @param {string} code тело скрипта; результат — echo json_encode(...)
 * @param {Record<string, string>} [env]
 */
export function php(code, env = {}) {
    const script = `$config = require ${JSON.stringify(ROOT + '/bootstrap.php')};\n${code}`;
    const out = execFileSync('php', ['-r', script], { env: { ...process.env, ...env }, encoding: 'utf8', maxBuffer: 10_000_000 });
    return JSON.parse(out);
}
