// Минимальный SOCKS5-сервер для тестов прокси: CONNECT, без авторизации или логин/пароль (RFC 1929),
// адреса IPv4 и доменные имена (socks5h). Записывает, к чему подключался клиент.
import net from 'node:net';

export async function startSocks5({ user = null, pass = null } = {}) {
    /** @type {{host: string, port: number, user: ?string}[]} */
    const connects = [];
    const sockets = new Set();
    const server = net.createServer((client) => {
        sockets.add(client);
        client.on('close', () => sockets.delete(client));
        client.on('error', () => {});
        let buf = Buffer.alloc(0);
        let stage = 'greeting';
        let who = null;
        const take = (n) => {
            const b = buf.subarray(0, n);
            buf = buf.subarray(n);
            return b;
        };
        client.on('data', (d) => {
            buf = Buffer.concat([buf, d]);
            for (;;) {
                if (stage === 'greeting') {
                    if (buf.length < 2 || buf.length < 2 + buf[1]) return;
                    const methods = [...take(2 + buf[1]).subarray(2)];
                    const want = user === null ? 0x00 : 0x02;
                    if (!methods.includes(want)) {
                        client.end(Buffer.from([5, 0xff]));
                        return;
                    }
                    client.write(Buffer.from([5, want]));
                    stage = user === null ? 'request' : 'auth';
                } else if (stage === 'auth') {
                    if (buf.length < 2) return;
                    const ulen = buf[1];
                    if (buf.length < 3 + ulen || buf.length < 3 + ulen + buf[2 + ulen]) return;
                    const plen = buf[2 + ulen];
                    const b = take(3 + ulen + plen);
                    const u = b.subarray(2, 2 + ulen).toString();
                    const p = b.subarray(3 + ulen).toString();
                    const ok = u === user && p === pass;
                    client.write(Buffer.from([1, ok ? 0 : 1]));
                    if (!ok) {
                        client.end();
                        return;
                    }
                    who = u;
                    stage = 'request';
                } else if (stage === 'request') {
                    if (buf.length < 5) return;
                    const atyp = buf[3];
                    let len;
                    if (atyp === 1) len = 10;
                    else if (atyp === 3) len = 7 + buf[4];
                    else { client.end(Buffer.from([5, 8, 0, 1, 0, 0, 0, 0, 0, 0])); return; }
                    if (buf.length < len) return;
                    const b = take(len);
                    const host = atyp === 1 ? [...b.subarray(4, 8)].join('.') : b.subarray(5, 5 + b[4]).toString();
                    const port = b.readUInt16BE(len - 2);
                    connects.push({ host, port, user: who });
                    const target = net.connect(port, host === 'localhost' ? '127.0.0.1' : host, () => {
                        client.removeAllListeners('data');
                        client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
                        if (buf.length) target.write(buf);
                        client.pipe(target).pipe(client);
                    });
                    target.on('error', () => client.destroy());
                    stage = 'piped';
                    return;
                } else {
                    return;
                }
            }
        });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const { port } = /** @type {net.AddressInfo} */ (server.address());
    return {
        port,
        connects,
        close: () => {
            for (const s of sockets) s.destroy();
            return new Promise((r) => server.close(r));
        },
    };
}
