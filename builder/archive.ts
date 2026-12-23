/** Access to a Stellar history archive: which buckets make up the ledger, and their bytes. */
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import type { ReadableStream } from 'node:stream/web';
import type { Network } from './networks.ts';

/** The state of the whole ledger, as a list of content-addressed files. */
export interface Snapshot {
  ledger: number;
  /** SHA-256 of every bucket, newest first. An entry in a newer bucket replaces older ones. */
  buckets: string[];
}

interface HistoryArchiveState {
  currentLedger: number;
  networkPassphrase?: string;
  currentBuckets: { curr: string; snap: string }[];
}

const CHECKPOINT = 64;
const EMPTY_BUCKET = /^0+$/;

const folders = (hex: string) => [hex.slice(0, 2), hex.slice(2, 4), hex.slice(4, 6)].join('/');

function statePath(ledger?: number): string {
  if (ledger === undefined) return '.well-known/stellar-history.json';
  if ((ledger + 1) % CHECKPOINT !== 0)
    throw new RangeError(`Ledger ${ledger} is not a checkpoint: ledger + 1 must divide by 64`);
  const hex = ledger.toString(16).padStart(8, '0');
  return `history/${folders(hex)}/history-${hex}.json`;
}

/** Reads the newest snapshot, or the one of a given checkpoint ledger. */
export async function fetchSnapshot(network: Network, ledger?: number): Promise<Snapshot> {
  const url = `${network.archive}/${statePath(ledger)}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`The archive answered HTTP ${response.status} for ${url}`);
  const state = (await response.json()) as HistoryArchiveState;
  if (state.networkPassphrase && state.networkPassphrase !== network.passphrase)
    throw new Error(`The archive belongs to another network: ${state.networkPassphrase}`);
  const buckets = state.currentBuckets
    .flatMap(({ curr, snap }) => [curr, snap])
    .filter((hash) => !EMPTY_BUCKET.test(hash));
  return { ledger: state.currentLedger, buckets };
}

export const bucketFile = (hash: string) => `bucket-${hash}.xdr.gz`;

/** A compressed bucket, plus what to do once its content proved to be right or wrong. */
export interface BucketSource {
  stream: Readable;
  /** Keeps the file in the cache. Call it only after checking the hash. */
  keep(): Promise<void>;
  /** Removes the file from the cache, so that the next attempt downloads it again. */
  discard(): Promise<void>;
}

/** Opens a bucket from the cache folder, or downloads it while saving a copy there. */
export async function openBucket(
  archive: string,
  hash: string,
  cacheDir?: string,
): Promise<BucketSource> {
  const cached = cacheDir && path.join(cacheDir, bucketFile(hash));
  const nothing = async () => {};
  if (cached && existsSync(cached)) {
    const discard = () => rm(cached, { force: true });
    return { stream: createReadStream(cached), keep: nothing, discard };
  }

  const url = `${archive}/bucket/${folders(hash)}/${bucketFile(hash)}`;
  const response = await fetch(url);
  if (!response.ok || !response.body)
    throw new Error(`The archive answered HTTP ${response.status} for ${url}`);
  const download = Readable.fromWeb(response.body as ReadableStream);
  if (!cached) return { stream: download, keep: nothing, discard: nothing };

  await mkdir(cacheDir, { recursive: true });
  const partial = `${cached}.${process.pid}.part`;
  const file = createWriteStream(partial);
  const stream = new PassThrough();
  download.on('error', (error) => stream.destroy(error));
  file.on('error', (error) => stream.destroy(error));
  download.pipe(file);
  download.pipe(stream);
  return {
    stream,
    keep: async () => {
      await finished(file);
      await rename(partial, cached);
    },
    discard: async () => {
      file.destroy();
      await rm(partial, { force: true });
    },
  };
}
