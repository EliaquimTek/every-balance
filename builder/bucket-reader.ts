/**
 * Reads a bucket: a gzipped stream of `BucketEntry` records. Only the keys of trustlines,
 * offers and data entries are kept. Balances are never read, because they would be old.
 */
import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { AssetType, EntryType } from '../src/subentry.ts';

/** `BucketEntryType` values from the Stellar protocol. */
const BucketEntryType = { meta: -1, live: 0, dead: 1, init: 2 } as const;

const LAST_FRAGMENT = 0x80000000;
const KEY_TYPE_AND_KEY = 36;

export interface SubentryRecord {
  type: 1 | 2 | 3;
  /** `false` when the bucket says that the entry was deleted. */
  alive: boolean;
  /** Public key of the owner. */
  account: Buffer;
  /** Raw `TrustLineAsset`, big-endian offer ID, or name of the data entry. */
  id: Buffer;
}

function assetLength(type: number): number {
  switch (type) {
    case AssetType.alphanum4:
      return 4 + 4 + KEY_TYPE_AND_KEY;
    case AssetType.alphanum12:
      return 4 + 12 + KEY_TYPE_AND_KEY;
    case AssetType.poolShare:
      return 4 + 32;
    default:
      throw new TypeError(`Unexpected trustline asset type ${type}`);
  }
}

/** Decodes one `BucketEntry`. Returns `null` for everything that is not a subentry. */
export function decodeBucketEntry(entry: Buffer): SubentryRecord | null {
  const kind = entry.readInt32BE(0);
  if (kind === BucketEntryType.meta) return null;
  const alive = kind !== BucketEntryType.dead;
  // Live entries start with the ledger that changed them. Deleted ones are just a key.
  let offset = alive ? 8 : 4;
  const type = entry.readInt32BE(offset);
  if (type !== EntryType.trustline && type !== EntryType.offer && type !== EntryType.data)
    return null;
  offset += 4;
  const account = entry.subarray(offset + 4, offset + KEY_TYPE_AND_KEY);
  offset += KEY_TYPE_AND_KEY;
  if (type === EntryType.trustline) {
    const id = entry.subarray(offset, offset + assetLength(entry.readInt32BE(offset)));
    return { type, alive, account, id };
  }
  if (type === EntryType.offer)
    return { type, alive, account, id: entry.subarray(offset, offset + 8) };
  const length = entry.readUInt32BE(offset);
  return { type, alive, account, id: entry.subarray(offset + 4, offset + 4 + length) };
}

/**
 * Calls `onRecord` for every subentry of a bucket. The hash of the content is checked at
 * the end, so nothing may be published before the promise resolves. Records point into a
 * shared buffer: copy what has to survive the call.
 */
export async function readBucket(
  gzipped: Readable,
  hash: string,
  onRecord: (record: SubentryRecord) => void,
): Promise<{ entries: number; bytes: number }> {
  const sha256 = createHash('sha256');
  const gunzip = createGunzip({ chunkSize: 1 << 20 });
  let entries = 0;
  let bytes = 0;
  gzipped.on('data', (chunk: Buffer) => {
    bytes += chunk.length;
  });
  gzipped.on('error', (error) => gunzip.destroy(error));
  gzipped.on('close', () => {
    if (!gzipped.readableEnded) gunzip.destroy(new Error('The download was cut short'));
  });
  gzipped.pipe(gunzip);

  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of gunzip as AsyncIterable<Buffer>) {
    sha256.update(chunk);
    const data = rest.length > 0 ? Buffer.concat([rest, chunk]) : chunk;
    let offset = 0;
    while (offset + 4 <= data.length) {
      const mark = data.readUInt32BE(offset);
      if (mark < LAST_FRAGMENT) throw new Error('Fragmented records are not supported');
      const end = offset + 4 + (mark - LAST_FRAGMENT);
      if (end > data.length) break;
      const record = decodeBucketEntry(data.subarray(offset + 4, end));
      if (record) onRecord(record);
      entries++;
      offset = end;
    }
    rest = data.subarray(offset);
  }
  if (rest.length > 0) throw new Error(`Bucket ${hash} ends in the middle of a record`);
  const actual = sha256.digest('hex');
  if (actual !== hash) throw new Error(`Bucket ${hash} has another content: ${actual}`);
  return { entries, bytes };
}
