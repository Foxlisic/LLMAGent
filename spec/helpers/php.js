// Запуск PHP-версии для сверки результатов (пока PHP жива). Нет php — тесты сверки пропускаются.
import { execFile, execFileSync } from 'node:child_process';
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

/**
 * То же, но не блокируя процесс — когда PHP ходит в сервер этого же процесса (имитация модели).
 * @param {string} code
 * @param {Record<string, string>} [env]
 * @returns {Promise<any>}
 */
export function phpAsync(code, env = {}) {
    const script = `$config = require ${JSON.stringify(ROOT + '/bootstrap.php')};\n${code}`;
    return new Promise((resolve, reject) => {
        execFile('php', ['-r', script], { env: { ...process.env, ...env }, encoding: 'utf8', maxBuffer: 10_000_000 }, (err, out, stderr) => {
            if (err) {
                reject(new Error(`${err.message}\n${stderr}`));
                return;
            }
            try {
                resolve(JSON.parse(out));
            } catch {
                reject(new Error(`PHP вывел не JSON:\n${out}\n${stderr}`));
            }
        });
    });
}
