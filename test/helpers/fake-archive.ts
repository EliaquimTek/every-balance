/** A small history archive on localhost, written with the official SDK. */
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { Asset, StrKey, xdr } from '@stellar/stellar-sdk';
import type { Network } from '../../builder/networks.ts';

const ZERO = '0'.repeat(64);
const PASSPHRASE = 'Fake Network';

const publicKeyOf = (accountId: string) =>
  xdr.PublicKey.publicKeyTypeEd25519(StrKey.decodeEd25519PublicKey(accountId));

/** Subentry in the notation of the library, turned into a `LedgerKey` by the SDK. */
function ledgerKey(accountId: string, subentry: string): xdr.LedgerKey {
  const owner = publicKeyOf(accountId);
  if (subentry.includes(':')) {
    const [code = '', issuer = ''] = subentry.split(':');
    const asset = new Asset(code, issuer).toTrustLineXDRObject();
    return xdr.LedgerKey.trustline(new xdr.LedgerKeyTrustLine({ accountId: owner, asset }));
  }
  const [kind = '', value = ''] = subentry.split('#');
  if (kind === 'pool') {
    const asset = xdr.TrustLineAsset.assetTypePoolShare(new xdr.PoolId(Buffer.from(value, 'hex')));
    return xdr.LedgerKey.trustline(new xdr.LedgerKeyTrustLine({ accountId: owner, asset }));
  }
  if (kind === 'offer')
    return xdr.LedgerKey.offer(new xdr.LedgerKeyOffer({ sellerId: owner, offerId: BigInt(value) }));
  return xdr.LedgerKey.data(new xdr.LedgerKeyData({ accountId: owner, dataName: value }));
}

const int32 = (value: number) => {
  const bytes = Buffer.alloc(4);
  bytes.writeInt32BE(value);
  return bytes;
};

/** RFC 5531 record: the length with its highest bit set, then the content. */
const frame = (content: Buffer) => {
  const mark = Buffer.alloc(4);
  mark.writeUInt32BE((0x80000000 | content.length) >>> 0);
  return Buffer.concat([mark, content]);
};

export type Change = [kind: 'live' | 'init' | 'dead', accountId: string, subentry: string];

/**
 * Encodes a bucket. Live entries carry a fake value after the key, because the key fields
 * come first in every ledger entry and the reader must ignore the rest.
 */
export function encodeBucket(changes: Change[]): Buffer {
  const meta = frame(Buffer.concat([int32(-1), int32(23), int32(0)]));
  const records = changes.map(([kind, accountId, subentry]) => {
    const key = Buffer.from(ledgerKey(accountId, subentry).toXDR());
    if (kind === 'dead') return frame(Buffer.concat([int32(1), key]));
    const lastModified = int32(77);
    const value = Buffer.alloc(24, 0xab);
    return frame(Buffer.concat([int32(kind === 'init' ? 2 : 0), lastModified, key, value]));
  });
  return Buffer.concat([meta, ...records]);
}

export class FakeArchive {
  /** Requests for each path. */
  hits = new Map<string, number>();
  /** Answers with this status instead, the given number of times. */
  failures: { path: RegExp; times: number }[] = [];
  readonly #files = new Map<string, Buffer>();
  #server: Server | undefined;

  /** Publishes a snapshot. Buckets go from newest to oldest. */
  publish(ledger: number, buckets: Buffer[]): string[] {
    const hashes = buckets.map((content) => {
      const hash = createHash('sha256').update(content).digest('hex');
      this.replace(hash, content);
      return hash;
    });
    const state = {
      version: 2,
      currentLedger: ledger,
      networkPassphrase: PASSPHRASE,
      currentBuckets: Array.from({ length: 11 }, (_, level) => ({
        curr: hashes[level * 2] ?? ZERO,
        snap: hashes[level * 2 + 1] ?? ZERO,
      })),
    };
    const hex = ledger.toString(16).padStart(8, '0');
    const folder = `${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex.slice(4, 6)}`;
    const json = Buffer.from(JSON.stringify(state));
    this.#files.set('/.well-known/stellar-history.json', json);
    this.#files.set(`/history/${folder}/history-${hex}.json`, json);
    return hashes;
  }

  /** Stores any content under the name of a bucket, even when the hash is wrong. */
  replace(hash: string, content: Buffer): void {
    const folder = `${hash.slice(0, 2)}/${hash.slice(2, 4)}/${hash.slice(4, 6)}`;
    this.#files.set(`/bucket/${folder}/bucket-${hash}.xdr.gz`, gzipSync(content));
  }

  async start(): Promise<Network> {
    this.#server = createServer((request, response) => {
      const path = request.url ?? '';
      this.hits.set(path, (this.hits.get(path) ?? 0) + 1);
      const failure = this.failures.find((rule) => rule.times > 0 && rule.path.test(path));
      if (failure) failure.times--;
      const file = failure ? undefined : this.#files.get(path);
      response.writeHead(failure ? 503 : file ? 200 : 404).end(file);
    });
    await new Promise<void>((resolve) => this.#server?.listen(0, '127.0.0.1', resolve));
    const { port } = this.#server.address() as AddressInfo;
    return { name: 'fake', passphrase: PASSPHRASE, archive: `http://127.0.0.1:${port}` };
  }

  stop(): void {
    this.#server?.closeAllConnections();
    this.#server?.close();
  }
}
