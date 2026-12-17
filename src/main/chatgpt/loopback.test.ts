import { request } from 'node:http';
import { createServer } from 'node:net';
import { networkInterfaces } from 'node:os';
import { describe, expect, it } from 'vitest';
import { startLoopback } from './loopback';

/** GET на 127.0.0.1 с любым заголовком Host; null — соединение отвергнуто. */
function get(port: number, path: string, host = `127.0.0.1:${port}`, address = '127.0.0.1'): Promise<{ status: number; body: string; headers: Record<string, unknown> } | null> {
  return new Promise((resolve) => {
    const req = request({ host: address, port, path, headers: { host } }, (res) => {
      let body = '';
      res.on('data', (c: Buffer) => (body += c.toString()));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
    });
    req.on('error', () => resolve(null));
    req.end();
  });
}

const signal = () => new AbortController().signal;

describe('loopback для ответа браузера', () => {
  it('слушает только 127.0.0.1 на /auth/callback; адрес возврата — 127.0.0.1, не localhost', async () => {
    const loop = await startLoopback({ preferredPort: 0, page: 'Можно вернуться в программу' });
    try {
      expect(loop.redirectUri).toBe(`http://127.0.0.1:${loop.port}/auth/callback`);
      const lan = Object.values(networkInterfaces())
        .flat()
        .find((i) => i && i.family === 'IPv4' && !i.internal)?.address;
      if (lan) expect(await get(loop.port, '/auth/callback?code=x&state=y', `${lan}:${loop.port}`, lan)).toBeNull();
    } finally {
      loop.close();
    }
  });

  it('принимает один запрос: параметры отдаются, страница без параметров, затем порт закрыт', async () => {
    const loop = await startLoopback({ preferredPort: 0, page: 'Можно вернуться в программу' });
    const waiting = loop.waitForCode(signal());
    const res = await get(loop.port, '/auth/callback?code=c-fake&state=s-fake');
    expect(res?.status).toBe(200);
    expect(res?.body).toContain('Можно вернуться в программу');
    expect(res?.body).not.toContain('c-fake');
    expect(res?.headers['cache-control']).toBe('no-store');
    const params = await waiting;
    expect(params.get('code')).toBe('c-fake');
    expect(params.get('state')).toBe('s-fake');
    await expect.poll(() => get(loop.port, '/auth/callback?code=again&state=s')).toBeNull();
  });

  it('чужой путь, чужой Host (подмена DNS) и не GET — 404, ожидание идёт дальше', async () => {
    const loop = await startLoopback({ preferredPort: 0 });
    try {
      const waiting = loop.waitForCode(signal());
      expect((await get(loop.port, '/callback?code=x&state=y'))?.status).toBe(404);
      expect((await get(loop.port, '/auth/callback?code=x&state=y', `evil.example:${loop.port}`))?.status).toBe(404);
      const res = await get(loop.port, '/auth/callback?code=ok&state=s');
      expect(res?.status).toBe(200);
      expect((await waiting).get('code')).toBe('ok');
    } finally {
      loop.close();
    }
  });

  it('отмена закрывает порт и отклоняет ожидание', async () => {
    const loop = await startLoopback({ preferredPort: 0 });
    const controller = new AbortController();
    const waiting = loop.waitForCode(controller.signal);
    controller.abort();
    await expect(waiting).rejects.toBeDefined();
    await expect.poll(() => get(loop.port, '/auth/callback?code=x&state=y')).toBeNull();
  });

  it('занятый предпочтительный порт — берётся свободный', async () => {
    const busy = createServer();
    await new Promise<void>((resolve) => busy.listen(0, '127.0.0.1', resolve));
    const port = (busy.address() as { port: number }).port;
    const loop = await startLoopback({ preferredPort: port });
    try {
      expect(loop.port).not.toBe(port);
      expect(loop.port).toBeGreaterThan(0);
    } finally {
      loop.close();
      busy.close();
    }
  });
});
