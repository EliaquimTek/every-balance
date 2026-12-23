import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  type AccountRecord,
  decodeShard,
  encodeShard,
  recordId,
  shardName,
} from '../../src/directory-format.ts';
import { staticDirectory } from '../../src/index.ts';
import { decodeAccountId, encodeAccountId } from '../../src/strkey.ts';
import { randomAccountId } from '../helpers/fake-ledger.ts';

const random = (max: number) => Math.floor(Math.random() * max);
const sortedSet = (size: number, max: number) =>
  [...new Set(Array.from({ length: size }, () => random(max)))].sort((a, b) => a - b);

describe('the shard format', () => {
  it('returns what was written', () => {
    for (let round = 0; round < 50; round++) {
      const records: AccountRecord[] = sortedSet(random(60), 1 << 20).map((id) => ({
        id,
        assets: sortedSet(random(12), 400_000),
        offers: sortedSet(random(5), 2 ** 50),
        dataNames: Array.from({ length: random(4) }, () =>
          randomBytes(random(65)).toString('latin1'),
        ),
      }));
      assert.deepEqual([...decodeShard(encodeShard(records))], records);
    }
  });

  it('notices a truncated file', () => {
    const shard = encodeShard([{ id: 9, assets: [1, 300], offers: [], dataNames: ['name'] }]);
    for (let length = 1; length < shard.length; length++)
      assert.throws(() => [...decodeShard(shard.subarray(0, length))], RangeError);
  });

  it('places an account by the first 32 bits of its key', () => {
    const publicKey = Uint8Array.from([0xab, 0xcd, 0xef, 0x12, ...randomBytes(28)]);
    assert.equal(shardName(publicKey), 'abc');
    assert.equal(recordId(publicKey), 0xdef12);
    assert.equal(shardName(new Uint8Array(32)), '000');
  });
});

/** A static host whose files can change, and that remembers what was asked. */
function fakeHost(files: Map<string, Uint8Array | string>) {
  const requests: string[] = [];
  const fetch: typeof globalThis.fetch = async (url) => {
    const name = new URL(String(url)).pathname.slice(1);
    requests.push(name);
    const file = files.get(name);
    return file === undefined
      ? new Response(null, { status: 404 })
      : new Response(file as Uint8Array<ArrayBuffer>);
  };
  return { fetch, requests };
}

const account = randomAccountId();
const publicKey = decodeAccountId(account);
const shard = shardName(publicKey);
const asset = `USDC:${randomAccountId()}`;
const record = { id: recordId(publicKey), assets: [0], offers: [5], dataNames: ['x'] };

const publish = (files: Map<string, Uint8Array | string>, ledger: number) => {
  files.clear();
  files.set('testnet/manifest.json', JSON.stringify({ version: 1, ledger }));
  files.set(`testnet/${ledger}/accounts/${shard}.bin`, encodeShard([record]));
  files.set(`testnet/${ledger}/assets/0.json`, JSON.stringify([asset]));
};

describe('staticDirectory', () => {
  it('asks for a shard, never for an account', async () => {
    const files = new Map<string, Uint8Array | string>();
    publish(files, 63);
    const { fetch, requests } = fakeHost(files);
    const directory = staticDirectory('https://host.test/testnet/', { fetch });
    const answer = { ledger: 63, subentries: [asset, 'offer#5', 'data#x'] };
    assert.deepEqual(await directory(account), answer);
    assert.deepEqual(requests, [
      'testnet/manifest.json',
      `testnet/63/accounts/${shard}.bin`,
      'testnet/63/assets/0.json',
    ]);
    // Another account of the same shard makes exactly the same request.
    const neighbour = encodeAccountId(
      publicKey.map((byte, i) => (i === 31 ? byte ^ 1 : i === 2 ? byte ^ 1 : byte)),
    );
    requests.length = 0;
    assert.deepEqual(await directory(neighbour), { ledger: 63, subentries: [] });
    assert.deepEqual(requests, [`testnet/63/accounts/${shard}.bin`]);
  });

  it('knows the most held assets of the network', async () => {
    const files = new Map<string, Uint8Array | string>();
    publish(files, 63);
    files.set('testnet/63/assets/0.json', JSON.stringify(['A:1', 'B:2', 'C:3']));
    const { fetch } = fakeHost(files);
    const directory = staticDirectory('https://host.test/testnet', { fetch });
    assert.deepEqual(await directory.popularAssets(2), ['A:1', 'B:2']);
  });

  it('moves on when a new build replaces the files', async () => {
    const files = new Map<string, Uint8Array | string>();
    publish(files, 63);
    const { fetch } = fakeHost(files);
    const directory = staticDirectory('https://host.test/testnet', { fetch });
    assert.equal((await directory(account)).ledger, 63);
    publish(files, 127);
    assert.equal((await directory(account)).ledger, 127);
  });

  it('recovers after the host was down', async () => {
    const files = new Map<string, Uint8Array | string>();
    const { fetch } = fakeHost(files);
    const directory = staticDirectory('https://host.test/testnet', { fetch });
    await assert.rejects(directory(account), /HTTP 404/);
    publish(files, 63);
    assert.equal((await directory(account)).ledger, 63);
  });

  it('refuses a format that it does not know', async () => {
    const files = new Map([['testnet/manifest.json', JSON.stringify({ version: 2, ledger: 63 })]]);
    const { fetch } = fakeHost(files);
    const directory = staticDirectory('https://host.test/testnet', { fetch });
    await assert.rejects(directory(account), /Unsupported directory version 2/);
  });
});
