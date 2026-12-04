// Имитация OpenAI-совместимого сервера модели для тестов: сценарии ответов по очереди,
// запись всех запросов. Без зависимостей.
import http from 'node:http';

/**
 * Сценарий ответа на /v1/chat/completions:
 *   {json: {...}}                       — обычный ответ (stream: false)
 *   {sse: [obj|string, ...]}            — поток: объекты → "data: {...}", строки — как есть
 *   {raw: Buffer[]}                     — поток байтов как есть (проверка разрыва символов)
 *   {status: 500, body: '...'}          — ошибка HTTP
 *   {hang: true}                        — не отвечать (таймауты, отмена)
 *   {delay: мс}                         — пауза между кусками потока
 * @typedef {Record<string, any>} Scenario
 */
export async function startMockLlm({ models = ['mock-model'] } = {}) {
    /** @type {Scenario[]} */
    const queue = [];
    /** @type {{method: string, url: string, headers: http.IncomingHttpHeaders, body: any}[]} */
    const requests = [];
    /** @type {any} */
    let api = null;
    const server = http.createServer(async (req, res) => {
        let raw = '';
        for await (const chunk of req) {
            raw += chunk;
        }
        let body = null;
        try {
            body = raw === '' ? null : JSON.parse(raw);
        } catch {
            body = raw;
        }
        requests.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });

        if (req.url === '/v1/models') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ data: models.map((id) => ({ id })) }));
            return;
        }
        const routed = api.route?.(body) ?? null;
        const s = routed ?? queue.shift() ?? { json: completion('ok') };
        if (s.hang) {
            return; // соединение висит до закрытия клиентом или сервером
        }
        if (s.status) {
            res.writeHead(s.status, { 'Content-Type': 'application/json' });
            res.end(s.body ?? '');
            return;
        }
        if (s.json) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(s.json));
            return;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const parts = s.raw ?? (s.sse ?? []).map((x) => (typeof x === 'string' ? x : `data: ${JSON.stringify(x)}\n\n`));
        for (const part of parts) {
            if (res.destroyed) {
                return;
            }
            res.write(part);
            if (s.delay) {
                await new Promise((r) => setTimeout(r, s.delay));
            }
        }
        if (!s.raw && s.done !== false) {
            res.write('data: [DONE]\n\n');
        }
        res.end();
    });
    const sockets = new Set();
    server.on('connection', (sock) => {
        sockets.add(sock);
        sock.on('close', () => sockets.delete(sock));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
    api = {
        url: `http://127.0.0.1:${port}`,
        port,
        queue,
        requests,
        /** @param {...Scenario} s */
        push: (...s) => queue.push(...s),
        /**
         * Ответ по содержимому запроса раньше очереди (например, на запрос итога сводки); null — из очереди.
         * @type {?(body: any) => ?Scenario}
         */
        route: null,
        close: () => {
            for (const sock of sockets) {
                sock.destroy();
            }
            return new Promise((r) => server.close(r));
        },
    };
    return api;
}

/** Обычный ответ /v1/chat/completions */
export function completion(content, extra = {}) {
    return {
        choices: [{ message: { role: 'assistant', content, ...extra }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
    };
}

/** Кусок потока с delta */
export function delta(d, finish = null) {
    return { choices: [{ delta: d, finish_reason: finish }] };
}
