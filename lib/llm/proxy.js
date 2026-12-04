// @ts-check
import { LlmError } from './errors.js';

/**
 * SOCKS5-прокси для запросов к модели.
 *
 * Форматы: 'host', 'host:port', 'socks5://host:port', 'socks5h://user:pass@host:port'
 * (socks5h — DNS тоже через прокси; без схемы — socks5h), '' / 'none' / 'off' — без прокси.
 * Удалённый прокси не используется для локальных серверов модели (localhost, 127.*, ::1);
 * локальный прокси (ssh -D) — для всех адресов.
 *
 * @typedef {{url: string, shown: string, local: boolean}} Proxy
 *   url — для socks-proxy-agent (с логином и паролем), shown — для сообщений (пароль скрыт)
 */

/**
 * @param {unknown} value
 * @returns {?Proxy}
 */
export function parseProxy(value) {
    if (typeof value !== 'string') {
        return null;
    }
    let proxy = value.trim();
    if (proxy === '' || proxy === 'none' || proxy.toLowerCase() === 'off') {
        return null;
    }
    if (!/^[a-z0-9]+:\/\//i.test(proxy)) {
        proxy = 'socks5h://' + proxy;
    }

    let u;
    try {
        u = new URL(proxy);
    } catch {
        u = null;
    }
    const scheme = u ? u.protocol.replace(/:$/, '').toLowerCase() : '';
    if (!u || (scheme !== 'socks5' && scheme !== 'socks5h') || u.hostname === '') {
        throw new LlmError(
            `Прокси «${mask(proxy)}»: поддерживается только socks5 (socks5h — с DNS через прокси), формат socks5://[user:pass@]host:port`,
        );
    }
    // URL отбрасывает порт по умолчанию, а для socks его нет — пустой порт = 1080
    const port = u.port === '' ? 1080 : Number(u.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new LlmError(`Прокси «${mask(proxy)}»: недопустимый порт`);
    }
    const host = u.hostname.replace(/^\[(.*)\]$/, '$1');
    const auth = u.username !== '' ? `${u.username}:${u.password}@` : '';
    const hostPart = host.includes(':') ? `[${host}]` : host;
    return {
        url: `${scheme}://${auth}${hostPart}:${port}`,
        shown: `${scheme}://${u.username !== '' ? `${decodeURIComponent(u.username)}:***@` : ''}${hostPart}:${port}`,
        local: isLocalAddress(host),
    };
}

/** @param {string} host */
export function isLocalAddress(host) {
    const h = host.toLowerCase().replace(/^\[(.*)\]$/, '$1');
    return ['localhost', '127.0.0.1', '0.0.0.0', '::1'].includes(h) || h.startsWith('127.');
}

/**
 * Нужен ли прокси для запроса к адресу сервера модели.
 * @param {?Proxy} proxy
 * @param {string} baseUrl
 */
export function usesProxy(proxy, baseUrl) {
    if (proxy === null) {
        return false;
    }
    if (proxy.local) {
        return true;
    }
    let host = '';
    try {
        host = new URL(baseUrl).hostname;
    } catch {
        return true;
    }
    return !isLocalAddress(host);
}

/**
 * Скрыть пароль в строке прокси для сообщений: socks5://user:***@host:port.
 * @param {string} proxy
 */
export function mask(proxy) {
    return proxy.replace(/^([a-z0-9]+:\/\/)?([^:@/]+):[^@/]*@/i, (_, s = '', user) => `${s}${user}:***@`);
}
