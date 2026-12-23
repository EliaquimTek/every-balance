/** Builds whole directories from a fake archive and reads them with the real client. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { gzipSync } from 'node:zlib';
import { StrKey } from '@stellar/stellar-sdk';
import { type BuildOptions, buildDirectory } from '../../builder/build-directory.ts';
import type { Network } from '../../builder/networks.ts';
import { getAllBalances, staticDirectory } from '../../src/index.ts';
import { type Change, encodeBucket, FakeArchive } from '../helpers/fake-archive.ts';
import { FakeLedger, randomAccountId } from '../helpers/fake-ledger.ts';

const LEDGER = 127;
const alice = randomAccountId();
const bob = randomAccountId();
const usdc = `USDC:${randomAccountId()}`;
const euro = `EURO12:${randomAccountId()}`;
const pool = `pool#${randomBytes(32).toString('hex')}`;

let archive: FakeArchive;
let network: Network;
let folder: string;

before(async () => {
  archive = new FakeArchive();
  network = await archive.start();
});
after(() => archive.stop());
beforeEach(async () => {
  archive.hits.clear();
  archive.failures = [];
  folder = await mkdtemp(path.join(tmpdir(), 'every-balance-'));
});
afterEach(() => rm(folder, { recursive: true, force: true }));

const build = (options: Partial<BuildOptions> = {}) =>
  buildDirectory({
    network,
    outDir: path.join(folder, 'out'),
    workDir: path.join(folder, 'work'),
    threads: 2,
    retryDelay: 1,
    ...options,
  });

/** A `fetch` that reads the published folder, like a static host would. */
const host =
  (root = path.join(folder, 'out')): typeof fetch =>
  async (url) => {
    try {
      return new Response(await readFile(path.join(root, new URL(String(url)).pathname)));
    } catch {
      return new Response(null, { status: 404 });
    }
  };
const directory = () => staticDirectory('https://host.test', { fetch: host() });
const holdings = async (accountId: string) => (await directory()(accountId)).subentries.sort();

describe('buildDirectory', () => {
  it('lists what every account holds, of every kind', async () => {
    const aliceHolds = [usdc, euro, pool, 'offer#4294967299', 'data#name', 'data#config.x'];
    archive.publish(LEDGER, [
      encodeBucket([
        ...aliceHolds.map((subentry): Change => ['live', alice, subentry]),
        ['init', bob, usdc],
      ]),
    ]);
    const manifest = await build();
    assert.deepEqual(await holdings(alice), aliceHolds.sort());
    assert.deepEqual(await holdings(bob), [usdc]);
    assert.deepEqual(await holdings(randomAccountId()), []);
    assert.equal(manifest.ledger, LEDGER);
    assert.equal(manifest.accounts, 2);
    assert.equal(manifest.subentries, 7);
    assert.equal(manifest.assets, 3);
    assert.deepEqual(await directory().manifest(), manifest);
  });

  it('lets newer buckets replace older ones', async () => {
    const [a, b, c, d] = ['A', 'B', 'C', 'D'].map((code) => `${code}:${randomAccountId()}`) as [
      string,
      string,
      string,
      string,
    ];
    archive.publish(LEDGER, [
      encodeBucket([
        ['dead', alice, a],
        ['live', alice, b],
      ]),
      encodeBucket([
        ['live', alice, a],
        ['dead', alice, b],
        ['dead', alice, c],
      ]),
      encodeBucket([
        ['init', alice, a],
        ['init', alice, b],
        ['init', alice, c],
        ['init', alice, d],
      ]),
    ]);
    // a: created, changed, deleted · b: created, deleted, created again · c: deleted · d: old
    const manifest = await build();
    assert.deepEqual(await holdings(alice), [b, d]);
    assert.equal(manifest.assets, 2); // assets that nobody holds any more are not published
  });

  it('keeps accounts apart, and merges only those that share 32 bits', async () => {
    const twin = Buffer.from(StrKey.decodeEd25519PublicKey(alice));
    twin[31] = (twin[31] as number) ^ 1;
    const near = Buffer.from(StrKey.decodeEd25519PublicKey(alice));
    near[3] = (near[3] as number) ^ 1;
    archive.publish(LEDGER, [
      encodeBucket([
        ['live', alice, usdc],
        ['live', StrKey.encodeEd25519PublicKey(twin), usdc],
        ['live', StrKey.encodeEd25519PublicKey(twin), euro],
        ['live', StrKey.encodeEd25519PublicKey(near), pool],
      ]),
    ]);
    const manifest = await build();
    assert.equal(manifest.accounts, 3);
    assert.deepEqual(await holdings(alice), [euro, usdc]);

    // The extra candidate of the twin does no harm: the ledger says it does not exist.
    const ledger = new FakeLedger();
    ledger.set(alice, { lines: [{ asset: usdc }] });
    const result = await getAllBalances(alice, { rpc: ledger.rpc, directory: directory() });
    assert.ok(result.exists && result.complete);
    assert.equal(result.balances.length, 1);
  });

  it('agrees with a simple reference model on random histories', async () => {
    const pick = <T>(items: T[]) => items[Math.floor(Math.random() * items.length)] as T;
    const accounts = Array.from({ length: 40 }, randomAccountId);
    const assets = Array.from({ length: 700 }, (_, i) => `T${i}:${randomAccountId()}`);
    const expected = new Map(accounts.map((account) => [account, new Set<string>()]));
    const oldestFirst = Array.from({ length: 6 }, () => {
      // A bucket mentions each entry at most once.
      const changes = new Map<string, Change>();
      for (let i = 0; i < 600; i++) {
        const account = pick(accounts);
        const other = [`offer#${1 + Math.floor(Math.random() * 1e10)}`, `data#n${i % 9}`];
        const subentry = Math.random() < 0.8 ? pick(assets) : pick(other);
        const kind = pick(['live', 'init', 'dead'] as const);
        changes.set(account + subentry, [kind, account, subentry]);
      }
      for (const [kind, account, subentry] of changes.values())
        if (kind === 'dead') expected.get(account)?.delete(subentry);
        else expected.get(account)?.add(subentry);
      return encodeBucket([...changes.values()]);
    });
    archive.publish(LEDGER, oldestFirst.reverse());
    const manifest = await build();
    assert.ok(manifest.assets > 512, 'the test must cover more than one asset table');
    for (const [account, subentries] of expected)
      assert.deepEqual(await holdings(account), [...subentries].sort());
  });

  it('gives the same digest for the same ledger, with any number of threads', async () => {
    const lines = Array.from({ length: 300 }, (_, i): Change => {
      return ['live', randomAccountId(), i % 3 ? usdc : `N${i}:${randomAccountId()}`];
    });
    archive.publish(LEDGER, [encodeBucket(lines), encodeBucket([['live', bob, euro]])]);
    const first = await build({ threads: 1 });
    const second = await build({ threads: 3, ledger: LEDGER, outDir: path.join(folder, 'again') });
    assert.equal(second.digest, first.digest);
  });
});

describe('a build that goes wrong', () => {
  const content = encodeBucket([['live', alice, usdc]]);

  it('refuses a bucket whose content does not match its hash', async () => {
    const [hash = ''] = archive.publish(LEDGER, [content]);
    archive.replace(hash, encodeBucket([['live', alice, euro]]));
    await assert.rejects(build(), /has another content/);
    assert.deepEqual(await readdir(path.join(folder, 'out')), [String(LEDGER)]); // no manifest
  });

  it('refuses the archive of another network', async () => {
    archive.publish(LEDGER, [content]);
    const other = { ...network, passphrase: 'Another Network' };
    await assert.rejects(build({ network: other }), /belongs to another network/);
  });

  it('refuses ledgers that are not checkpoints', async () => {
    await assert.rejects(build({ ledger: 100 }), RangeError);
  });

  it('retries a download that fails', async () => {
    archive.publish(LEDGER, [content]);
    archive.failures = [{ path: /bucket/, times: 1 }];
    await build();
    assert.deepEqual(await holdings(alice), [usdc]);
  });
});

describe('the bucket cache', () => {
  it('downloads each bucket once and forgets the ones that are gone', async () => {
    const cacheDir = path.join(folder, 'cache');
    const old = encodeBucket([['live', alice, usdc]]);
    const downloads = () =>
      [...archive.hits].filter(([name]) => name.startsWith('/bucket/')).map(([, hits]) => hits);

    archive.publish(LEDGER, [encodeBucket([['live', bob, euro]]), old]);
    await build({ cacheDir });
    assert.equal((await readdir(cacheDir)).length, 2);
    await build({ cacheDir });
    assert.deepEqual(downloads(), [1, 1]);

    const [kept] = archive.publish(LEDGER + 64, [old]);
    await build({ cacheDir });
    assert.deepEqual(await readdir(cacheDir), [`bucket-${kept}.xdr.gz`]);
    assert.deepEqual(downloads(), [1, 1]);
  });

  it('does not trust its own files, and repairs them', async () => {
    const cacheDir = path.join(folder, 'cache');
    const [hash] = archive.publish(LEDGER, [encodeBucket([['live', alice, usdc]])]);
    await build({ cacheDir });
    const [file = ''] = await readdir(cacheDir);
    await writeFile(path.join(cacheDir, file), gzipSync(encodeBucket([['live', alice, euro]])));
    await build({ cacheDir });
    assert.equal(file, `bucket-${hash}.xdr.gz`);
    assert.deepEqual(await holdings(alice), [usdc]);
  });
});
