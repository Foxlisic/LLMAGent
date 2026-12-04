// @ts-check
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * @typedef {{code: number, out: string, err: string, timedOut: boolean, cut: boolean}} RunResult
 *   code — код выхода (при убийстве по сигналу: 128 + номер, как в shell); out/err — UTF-8 (битые байты → U+FFFD)
 */

/**
 * Запуск внешней программы без shell (argv), с таймаутом и лимитом вывода.
 * При превышении лимита вывода или таймауте процесс получает SIGTERM (как proc_terminate в PHP).
 * @param {string[]} argv
 * @param {object} [opt]
 * @param {?string} [opt.cwd]
 * @param {number} [opt.timeout]   секунд
 * @param {number} [opt.maxBytes]  лимит stdout в байтах; stderr копится до того же лимита
 * @param {?string|Buffer} [opt.stdin] данные на вход (null — /dev/null)
 * @param {Record<string, string|undefined>} [opt.env]
 * @returns {Promise<RunResult & {outBytes: Buffer}>}
 */
export function run(argv, { cwd = null, timeout = 60, maxBytes = 1_000_000, stdin = null, env = process.env } = {}) {
    return new Promise((resolve, reject) => {
        let child;
        try {
            child = spawn(argv[0], argv.slice(1), {
                cwd: cwd ?? undefined,
                env,
                stdio: [stdin === null ? 'ignore' : 'pipe', 'pipe', 'pipe'],
                shell: false,
                windowsHide: true,
            });
        } catch (e) {
            reject(new Error('Не удалось запустить ' + argv[0] + ': ' + (/** @type {Error} */ (e)).message));
            return;
        }
        /** @type {Buffer[]} */
        const out = [];
        /** @type {Buffer[]} */
        const err = [];
        let outLen = 0;
        let errLen = 0;
        let cut = false;
        let timedOut = false;
        let failed = /** @type {?Error} */ (null);

        const stop = () => {
            if (child.exitCode === null && child.signalCode === null) {
                child.kill('SIGTERM');
            }
        };
        const timer = setTimeout(() => {
            timedOut = true;
            stop();
        }, timeout * 1000);

        child.stdout?.on('data', (/** @type {Buffer} */ d) => {
            if (cut) {
                return;
            }
            out.push(d);
            outLen += d.length;
            if (outLen > maxBytes) {
                cut = true;
                stop();
            }
        });
        child.stderr?.on('data', (/** @type {Buffer} */ d) => {
            if (errLen < maxBytes) {
                err.push(d);
                errLen += d.length;
            }
        });
        child.on('error', (e) => {
            failed = e;
        });
        child.on('close', (code, signal) => {
            clearTimeout(timer);
            if (failed) {
                reject(new Error('Не удалось запустить ' + argv[0] + ': ' + failed.message));
                return;
            }
            const outBytes = Buffer.concat(out);
            resolve({
                code: code ?? (signal ? 128 + signalNumber(signal) : -1),
                out: outBytes.toString('utf8'),
                outBytes,
                err: Buffer.concat(err).toString('utf8'),
                timedOut,
                cut,
            });
        });
        if (stdin !== null && child.stdin) {
            child.stdin.on('error', () => {}); // процесс мог не читать вход
            child.stdin.end(stdin);
        }
    });
}

/**
 * Запуск с выводом прямо в консоль (долгие команды вроде docker build). Возвращает код выхода.
 * @param {string[]} argv
 * @param {?string} [cwd]
 * @returns {Promise<number>}
 */
export function passthru(argv, cwd = null) {
    return new Promise((resolve, reject) => {
        const child = spawn(argv[0], argv.slice(1), { cwd: cwd ?? undefined, stdio: ['ignore', 'inherit', 'inherit'], shell: false });
        child.on('error', (e) => reject(new Error('Не удалось запустить ' + argv[0] + ': ' + e.message)));
        child.on('close', (code, signal) => resolve(code ?? (signal ? 128 + signalNumber(signal) : -1)));
    });
}

/**
 * Есть ли исполняемая программа: путь с / — проверка файла, иначе поиск в PATH.
 * @param {string} cmd
 * @param {string} [pathEnv]
 */
export function commandExists(cmd, pathEnv = process.env.PATH ?? '') {
    const executable = (/** @type {string} */ p) => {
        try {
            fs.accessSync(p, fs.constants.X_OK);
            return fs.statSync(p).isFile();
        } catch {
            return false;
        }
    };
    if (cmd.includes('/')) {
        return executable(cmd);
    }
    return pathEnv.split(path.delimiter).some((dir) => dir !== '' && executable(path.join(dir, cmd)));
}

/** @param {NodeJS.Signals} signal */
function signalNumber(signal) {
    return { SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 }[signal] ?? 0;
}
