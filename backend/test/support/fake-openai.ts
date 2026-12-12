import * as http from 'http';
import { AddressInfo } from 'net';

export interface FakeReply { content?: string; calls?: Array<{ name: string; args: unknown }>; status?: number; error?: string; delayMs?: number; usage?: { prompt_tokens: number; completion_tokens: number } }

/** TEST DOUBLE ONLY: a real HTTP server speaking the OpenAI chat-completions protocol, scripted per request. */
export async function startFakeOpenAi(handler: (body: any, n: number, headers: http.IncomingHttpHeaders) => FakeReply | Promise<FakeReply>) {
  const requests: any[] = []; const headers: http.IncomingHttpHeaders[] = [];
  const server = http.createServer((req, res) => {
    let raw = ''; req.on('data', (d) => (raw += d));
    req.on('end', async () => {
      const body = JSON.parse(raw || '{}'); requests.push(body); headers.push(req.headers);
      const r = await handler(body, requests.length, req.headers);
      if (r.delayMs) await new Promise<void>((x) => { const t = setTimeout(x, r.delayMs); t.unref(); res.on('close', () => { clearTimeout(t); x(); }); });   // never outlives the connection or the test
      if (res.destroyed) return;
      if (r.status && r.status >= 400) { res.writeHead(r.status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: r.error ?? 'error' } })); return; }
      const message: any = { role: 'assistant', content: r.content ?? null };
      if (r.calls?.length) message.tool_calls = r.calls.map((c, i) => ({ id: `call_${requests.length}_${i}`, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } }));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'x', choices: [{ index: 0, message, finish_reason: r.calls?.length ? 'tool_calls' : 'stop' }], usage: r.usage ?? { prompt_tokens: 100, completion_tokens: 20 } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  return { url, requests, headers, close: () => new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); }) };
}
