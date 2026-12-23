import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';
import { createRpc, RpcError } from '../../src/index.ts';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** Runs a call to its end while skipping every wait. */
async function withoutWaiting<T>(run: () => Promise<T>): Promise<T> {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const pending = run().finally(() => clearInterval(ticker));
    const ticker = setInterval(() => mock.timers.tick(60_000), 1);
    return await pending;
  } finally {
    mock.timers.reset();
  }
}

describe('createRpc', () => {
  it('sends JSON-RPC with the headers of the caller and returns the result', async () => {
    const fetch = mock.fn(async (_url: unknown, _init?: RequestInit) => json({ result: { a: 1 } }));
    const rpc = createRpc('https://rpc.test', { fetch, headers: { 'x-api-key': 'k' } });
    assert.deepEqual(await rpc('getHealth', { b: 2 }), { a: 1 });
    const [url, init] = fetch.mock.calls[0]?.arguments ?? [];
    assert.equal(url, 'https://rpc.test');
    assert.deepEqual(init?.headers, { 'content-type': 'application/json', 'x-api-key': 'k' });
    assert.deepEqual(JSON.parse(String(init?.body)), {
      jsonrpc: '2.0',
      id: 1,
      method: 'getHealth',
      params: { b: 2 },
    });
  });

  it('waits and tries again when the server is busy', async () => {
    const answers = [json({}, 429), json({}, 503), json({ result: 'ok' })];
    const fetch = mock.fn(async () => answers.shift() as Response);
    const rpc = createRpc('https://rpc.test', { fetch });
    assert.equal(await withoutWaiting(() => rpc('getHealth', {})), 'ok');
    assert.equal(fetch.mock.callCount(), 3);
  });

  it('waits as long as the server asks', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const busy = new Response('', { status: 429, headers: { 'retry-after': '10' } });
      const answers = [busy, json({ result: 'ok' })];
      const fetch = mock.fn(async () => answers.shift() as Response);
      const answer = createRpc('https://rpc.test', { fetch })('getHealth', {});
      const settle = () => new Promise((resolve) => setImmediate(resolve));
      await settle();
      mock.timers.tick(9_999);
      await settle();
      assert.equal(fetch.mock.callCount(), 1);
      mock.timers.tick(600);
      assert.equal(await answer, 'ok');
    } finally {
      mock.timers.reset();
    }
  });

  it('gives up after the number of retries', async () => {
    const fetch = mock.fn(async () => json({}, 429));
    const rpc = createRpc('https://rpc.test', { fetch, retries: 2 });
    await assert.rejects(
      withoutWaiting(() => rpc('getHealth', {})),
      /HTTP 429/,
    );
    assert.equal(fetch.mock.callCount(), 3);
  });

  it('does not repeat a request that the server refused', async () => {
    const fetch = mock.fn(async () => json({}, 403));
    await assert.rejects(createRpc('https://rpc.test', { fetch })('getHealth', {}), /HTTP 403/);
    assert.equal(fetch.mock.callCount(), 1);
  });

  it('turns JSON-RPC errors into RpcError with their code', async () => {
    const fetch = async () => json({ error: { code: -32602, message: 'invalid params' } });
    await assert.rejects(createRpc('https://rpc.test', { fetch })('getEvents', {}), (error) => {
      assert.ok(error instanceof RpcError);
      assert.equal(error.code, -32602);
      assert.equal(error.message, 'invalid params');
      return true;
    });
  });
});
