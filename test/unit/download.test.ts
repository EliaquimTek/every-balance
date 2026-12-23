import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, it } from 'node:test';
import { download } from '../../builder/download.ts';

const content = randomBytes(300_000);
let server: Server;

async function serve(listener: RequestListener): Promise<string> {
  server = createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/file`;
}
afterEach(() => {
  server.closeAllConnections();
  server.close();
});

const startOf = (range = '') => Number(/^bytes=(\d+)-$/.exec(range)?.[1] ?? 0);

async function read(url: string, idleLimit = 5_000): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of download(url, { retryDelay: 1, idleLimit })) chunks.push(chunk);
  return Buffer.concat(chunks);
}

describe('download', () => {
  it('continues where a broken connection stopped', async () => {
    const starts: number[] = [];
    const url = await serve((request, response) => {
      const start = startOf(request.headers.range);
      starts.push(start);
      const body = content.subarray(start);
      response.writeHead(start ? 206 : 200, { 'content-length': body.length });
      if (starts.length <= 3) response.write(body.subarray(0, 70_000), () => response.destroy());
      else response.end(body);
    });
    assert.ok((await read(url)).equals(content));
    assert.equal(starts.length, 4);
    assert.equal(starts[0], 0);
    assert.ok((starts[3] as number) > 0, 'the last request must not start again');
  });

  it('continues after a connection that goes silent', async () => {
    let requests = 0;
    const url = await serve((request, response) => {
      const body = content.subarray(startOf(request.headers.range));
      response.writeHead(requests ? 206 : 200, { 'content-length': body.length });
      if (requests++ === 0) response.write(body.subarray(0, 1_000));
      else response.end(body);
    });
    assert.ok((await read(url, 100)).equals(content));
    assert.equal(requests, 2);
  });

  it('does not blame the connection when the reader is slow', async () => {
    let requests = 0;
    const url = await serve((_request, response) => {
      requests++;
      response.writeHead(200, { 'content-length': content.length }).end(content);
    });
    const chunks: Uint8Array[] = [];
    for await (const chunk of download(url, { retryDelay: 1, idleLimit: 50 })) {
      if (chunks.length === 0) await new Promise((resolve) => setTimeout(resolve, 200));
      chunks.push(chunk);
    }
    assert.ok(Buffer.concat(chunks).equals(content));
    assert.equal(requests, 1);
  });

  it('gives up at once when the file does not exist', async () => {
    let requests = 0;
    const url = await serve((_request, response) => {
      requests++;
      response.writeHead(404).end();
    });
    await assert.rejects(read(url), /HTTP 404/);
    assert.equal(requests, 1);
  });

  it('gives up when nothing arrives after several attempts', async () => {
    let requests = 0;
    const url = await serve((_request, response) => {
      requests++;
      response.writeHead(503).end();
    });
    await assert.rejects(read(url), /HTTP 503/);
    assert.equal(requests, 6);
  });
});
