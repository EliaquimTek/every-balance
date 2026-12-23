/**
 * The three stages of a build. Each one works on a piece that is independent of the others,
 * so worker threads can run them in any order.
 *
 * 1. `splitBucket`: a bucket becomes 256 temporary files, by first byte of the account.
 * 2. `resolvePartition`: one of those 256 parts, from every bucket, becomes 16 shards that
 *    contain only what still exists. They stay in memory, with provisional asset numbers.
 * 3. `finishPartition`: assets are renumbered by popularity and the shards are published.
 */
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import { bytesToLatin1 } from '../src/bytes.ts';
import {
  type AccountRecord,
  decodeShard,
  encodeShard,
  recordId,
  shardName,
} from '../src/directory-format.ts';
import { EntryType, readTrustlineAsset } from '../src/subentry.ts';
import { XdrReader } from '../src/xdr.ts';
import { openBucket } from './archive.ts';
import { readBucket } from './bucket-reader.ts';

export const PARTITIONS = 256;
const BUFFER_SIZE = 1 << 16;
/** alive, type, 31 bytes of key (the first one is the partition), length of the ID */
const HEADER = 1 + 1 + 31 + 1;
const ASSET_NUMBER = 4;
const DOWNLOAD_ATTEMPTS = 4;

const splitFile = (workDir: string, bucket: number, partition: number) =>
  path.join(workDir, `split-${bucket}-${partition}.bin`);
export const assetNamesFile = (workDir: string, bucket: number) =>
  path.join(workDir, `assets-${bucket}.json`);

/** Appends to 256 files, holding a buffer for each one. Files without content do not exist. */
class PartitionWriter {
  readonly #workDir: string;
  readonly #bucket: number;
  readonly #files = new Map<number, number>();
  readonly #buffers = Array.from({ length: PARTITIONS }, () => Buffer.allocUnsafe(BUFFER_SIZE));
  readonly #used = new Uint32Array(PARTITIONS);

  constructor(workDir: string, bucket: number) {
    this.#workDir = workDir;
    this.#bucket = bucket;
    for (let partition = 0; partition < PARTITIONS; partition++)
      rmSync(splitFile(workDir, bucket, partition), { force: true }); // left by a failed attempt
  }

  write(alive: boolean, type: number, account: Buffer, id: Buffer): void {
    const partition = account[0] as number;
    const size = HEADER + id.length;
    if ((this.#used[partition] as number) + size > BUFFER_SIZE) this.#flush(partition);
    const buffer = this.#buffers[partition] as Buffer;
    const start = this.#used[partition] as number;
    buffer[start] = alive ? 1 : 0;
    buffer[start + 1] = type;
    account.copy(buffer, start + 2, 1);
    buffer[start + HEADER - 1] = id.length;
    id.copy(buffer, start + HEADER);
    this.#used[partition] = start + size;
  }

  #flush(partition: number): void {
    const used = this.#used[partition] as number;
    if (used === 0) return;
    let file = this.#files.get(partition);
    if (file === undefined) {
      file = openSync(splitFile(this.#workDir, this.#bucket, partition), 'w');
      this.#files.set(partition, file);
    }
    writeSync(file, this.#buffers[partition] as Buffer, 0, used);
    this.#used[partition] = 0;
  }

  close(): void {
    for (let partition = 0; partition < PARTITIONS; partition++) this.#flush(partition);
    for (const file of this.#files.values()) closeSync(file);
  }
}

export interface SplitTask {
  stage: 'split';
  workDir: string;
  archive: string;
  cacheDir?: string;
  bucket: number;
  hash: string;
  /** Milliseconds before a failed download starts again. It doubles every time. */
  retryDelay: number;
}

export interface SplitResult {
  entries: number;
  bytes: number;
}

async function splitOnce(task: SplitTask): Promise<SplitResult> {
  const { workDir, bucket, hash } = task;
  const numbers = new Map<string, number>();
  const names: string[] = [];
  const number = Buffer.alloc(ASSET_NUMBER);
  const writer = new PartitionWriter(workDir, bucket);
  const source = await openBucket(task.archive, hash, task.cacheDir);
  try {
    const result = await readBucket(source.stream, hash, ({ type, alive, account, id }) => {
      if (type !== EntryType.trustline) return writer.write(alive, type, account, id);
      const raw = id.toString('latin1');
      let index = numbers.get(raw);
      if (index === undefined) {
        const name = readTrustlineAsset(new XdrReader(id));
        if (name === null) throw new TypeError('A trustline cannot hold the native asset');
        index = names.push(name) - 1;
        numbers.set(raw, index);
      }
      number.writeUInt32LE(index);
      writer.write(alive, type, account, number);
    });
    await source.keep();
    writeFileSync(assetNamesFile(workDir, bucket), JSON.stringify(names));
    return result;
  } catch (error) {
    await source.discard();
    throw error;
  } finally {
    writer.close();
  }
}

export async function splitBucket(task: SplitTask): Promise<SplitResult> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await splitOnce(task);
    } catch (error) {
      if (attempt === DOWNLOAD_ATTEMPTS) throw error;
      await new Promise((resolve) => setTimeout(resolve, task.retryDelay * 2 ** (attempt - 1)));
    }
  }
}

export interface ResolveTask {
  stage: 'resolve';
  workDir: string;
  partition: number;
  /** For each bucket, newest first: provisional number of each of its assets. */
  assetNumbers: Uint32Array[];
  assetCount: number;
}

export interface ResolveResult {
  accounts: number;
  subentries: number;
  /** The 16 shards of the partition, encoded with provisional asset numbers. */
  shards: Uint8Array[];
  /** How many accounts hold each asset, by provisional number. */
  holders: Uint32Array;
}

const shardsOf = (partition: number) =>
  Array.from({ length: 16 }, (_, nibble) =>
    (partition * 16 + nibble).toString(16).padStart(3, '0'),
  );

const ascending = (a: number, b: number) => a - b;
const unique = (values: number[]) =>
  values.sort(ascending).filter((value, i) => i === 0 || value !== values[i - 1]);

export function resolvePartition(task: ResolveTask): ResolveResult {
  const { workDir, partition, assetNumbers } = task;
  const holders = new Uint32Array(task.assetCount);
  const seen = new Set<string>();
  const accounts = new Set<string>();
  const shards = new Map(
    shardsOf(partition).map((name) => [name, new Map<number, AccountRecord>()]),
  );
  const publicKey = new Uint8Array(32);
  publicKey[0] = partition;
  let subentries = 0;

  for (const [bucket, numbers] of assetNumbers.entries()) {
    const file = splitFile(workDir, bucket, partition);
    if (!existsSync(file)) continue;
    const data = readFileSync(file);
    for (let offset = 0; offset < data.length; ) {
      const alive = data[offset] === 1;
      const type = data[offset + 1];
      const start = offset + HEADER;
      const end = start + (data[start - 1] as number);
      if (type === EntryType.trustline)
        data.writeUInt32LE(numbers[data.readUInt32LE(start)] as number, start);
      const key = data.toString('latin1', offset + 1, end);
      const keyBytes = data.subarray(offset + 2, start - 1);
      offset = end;
      // Newest bucket first: whatever comes later about the same entry is out of date.
      if (seen.has(key)) continue;
      seen.add(key);
      if (!alive) continue;

      subentries++;
      accounts.add(keyBytes.toString('latin1'));
      publicKey.set(keyBytes, 1);
      const shard = shards.get(shardName(publicKey)) as Map<number, AccountRecord>;
      const id = recordId(publicKey);
      let record = shard.get(id);
      if (!record) {
        record = { id, assets: [], offers: [], dataNames: [] };
        shard.set(id, record);
      }
      if (type === EntryType.trustline) {
        const asset = data.readUInt32LE(start);
        record.assets.push(asset);
        holders[asset] = (holders[asset] as number) + 1;
      } else if (type === EntryType.offer) {
        const offer = Number(data.readBigInt64BE(start));
        if (!Number.isSafeInteger(offer)) throw new RangeError(`Offer ID ${offer} is too large`);
        record.offers.push(offer);
      } else {
        record.dataNames.push(bytesToLatin1(data.subarray(start, end)));
      }
    }
  }
  const encoded = [...shards.values()].map((shard) => {
    const records = [...shard.values()].sort((a, b) => a.id - b.id);
    for (const record of records) {
      record.assets = unique(record.assets);
      record.offers = unique(record.offers);
      record.dataNames.sort();
    }
    return encodeShard(records);
  });
  return { accounts: accounts.size, subentries, shards: encoded, holders };
}

export interface FinishTask {
  stage: 'finish';
  outDir: string;
  partition: number;
  shards: Uint8Array[];
  /** Final index of each asset, by provisional number. */
  ranks: Uint32Array;
}

export interface PublishedFile {
  path: string;
  bytes: number;
  sha256: string;
}

export function publishFile(outDir: string, name: string, content: Uint8Array): PublishedFile {
  writeFileSync(path.join(outDir, name), content);
  const sha256 = createHash('sha256').update(content).digest('hex');
  return { path: name, bytes: content.length, sha256 };
}

export function finishPartition(task: FinishTask): PublishedFile[] {
  const { outDir, partition, shards, ranks } = task;
  return shardsOf(partition).map((name, i) => {
    const records = [...decodeShard(shards[i] as Uint8Array)];
    for (const record of records)
      record.assets = record.assets.map((asset) => ranks[asset] as number).sort(ascending);
    return publishFile(outDir, `accounts/${name}.bin`, encodeShard(records));
  });
}
