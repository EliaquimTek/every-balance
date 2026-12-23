import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Manifest } from '../src/directory.ts';
import { ASSETS_PER_TABLE, FORMAT_VERSION } from '../src/directory-format.ts';
import { bucketFile, fetchSnapshot } from './archive.ts';
import type { Network } from './networks.ts';
import {
  assetNamesFile,
  PARTITIONS,
  type PublishedFile,
  publishFile,
  type ResolveResult,
  type SplitResult,
} from './stages.ts';
import { WorkerPool } from './worker-pool.ts';

export interface BuildOptions {
  network: Network;
  /** Folder of the directory. The files go to a subfolder named after the ledger. */
  outDir: string;
  /** Folder for temporary files. It is emptied before and after the build. */
  workDir: string;
  /** Keeps downloaded buckets, which never change, for the next build. */
  cacheDir?: string;
  /** Checkpoint ledger to build. Default: the newest one. */
  ledger?: number;
  threads: number;
  /** Milliseconds before the first retry of a failed download. Default: 2000. */
  retryDelay?: number;
  log?: (message: string) => void;
}

const megabytes = (bytes: number) => `${(bytes / 1e6).toFixed(1)} MB`;

/** Gives every asset one number, whichever bucket it appears in. */
async function numberAssets(workDir: string, buckets: number) {
  const numbers = new Map<string, number>();
  const assetNumbers: Uint32Array[] = [];
  for (let bucket = 0; bucket < buckets; bucket++) {
    const names: string[] = JSON.parse(await readFile(assetNamesFile(workDir, bucket), 'utf8'));
    assetNumbers.push(
      Uint32Array.from(names, (name) => {
        let number = numbers.get(name);
        if (number === undefined) {
          number = numbers.size;
          numbers.set(name, number);
        }
        return number;
      }),
    );
  }
  return { names: [...numbers.keys()], assetNumbers };
}

/** Sorts assets by number of holders, so that popular ones share the first tables. */
function rankAssets(names: string[], partitions: ResolveResult[]) {
  const holders = new Uint32Array(names.length);
  for (const partition of partitions)
    for (const [asset, count] of partition.holders.entries())
      holders[asset] = (holders[asset] as number) + count;
  const order = [...names.keys()]
    .filter((asset) => (holders[asset] as number) > 0)
    .sort(
      (a, b) =>
        (holders[b] as number) - (holders[a] as number) ||
        ((names[a] as string) < (names[b] as string) ? -1 : 1),
    );
  const ranks = new Uint32Array(names.length);
  for (const [rank, asset] of order.entries()) ranks[asset] = rank;
  return { ranks, ranked: order.map((asset) => names[asset] as string) };
}

/** One hash for the whole directory: the same ledger always gives the same value. */
function digestOf(files: PublishedFile[]): string {
  const sha256 = createHash('sha256');
  for (const file of files.toSorted((a, b) => (a.path < b.path ? -1 : 1)))
    sha256.update(`${file.sha256}  ${file.path}\n`);
  return sha256.digest('hex');
}

async function pruneCache(cacheDir: string, buckets: string[]): Promise<void> {
  const current = new Set(buckets.map(bucketFile));
  for (const name of await readdir(cacheDir))
    if (/^bucket-[0-9a-f]{64}\.xdr\.gz/.test(name) && !current.has(name))
      await rm(path.join(cacheDir, name));
}

export async function buildDirectory(options: BuildOptions): Promise<Manifest> {
  const { network, workDir, cacheDir, retryDelay = 2_000, log = () => {} } = options;
  const { ledger, buckets } = await fetchSnapshot(network, options.ledger);
  log(`${network.name} ledger ${ledger}, ${buckets.length} buckets`);

  const outDir = path.join(options.outDir, String(ledger));
  await rm(workDir, { recursive: true, force: true });
  await mkdir(workDir, { recursive: true });
  await mkdir(path.join(outDir, 'accounts'), { recursive: true });
  await mkdir(path.join(outDir, 'assets'), { recursive: true });

  const pool = new WorkerPool(options.threads);
  try {
    // Oldest first: old buckets are the largest and would otherwise finish alone.
    const split = await pool.run<SplitResult>(
      buckets
        .map((hash, bucket) => ({
          stage: 'split' as const,
          workDir,
          archive: network.archive,
          ...(cacheDir ? { cacheDir } : {}),
          bucket,
          hash,
          retryDelay,
        }))
        .reverse(),
      (done) => log(`read ${done}/${buckets.length} buckets`),
    );
    const entries = split.reduce((sum, result) => sum + result.entries, 0);
    const read = split.reduce((sum, result) => sum + result.bytes, 0);
    log(`${entries} ledger entries in ${megabytes(read)}, every hash matches`);

    const { names, assetNumbers } = await numberAssets(workDir, buckets.length);
    const partitions = Array.from({ length: PARTITIONS }, (_, partition) => partition);
    const resolved = await pool.run<ResolveResult>(
      partitions.map((partition) => ({
        stage: 'resolve',
        workDir,
        partition,
        assetNumbers,
        assetCount: names.length,
      })),
    );
    const accounts = resolved.reduce((sum, result) => sum + result.accounts, 0);
    const subentries = resolved.reduce((sum, result) => sum + result.subentries, 0);
    log(`${accounts} accounts hold ${subentries} subentries`);

    const { ranks, ranked } = rankAssets(names, resolved);
    const files = (
      await pool.run<PublishedFile[]>(
        resolved.map(({ shards }, partition) => ({
          stage: 'finish',
          outDir,
          partition,
          shards,
          ranks,
        })),
      )
    ).flat();
    for (let table = 0; table * ASSETS_PER_TABLE < ranked.length; table++) {
      const start = table * ASSETS_PER_TABLE;
      const content = JSON.stringify(ranked.slice(start, start + ASSETS_PER_TABLE));
      files.push(publishFile(outDir, `assets/${table}.json`, Buffer.from(content)));
    }

    const manifest: Manifest = {
      version: FORMAT_VERSION,
      network: network.name,
      networkPassphrase: network.passphrase,
      ledger,
      builtAt: new Date().toISOString(),
      accounts,
      subentries,
      assets: ranked.length,
      bytes: files.reduce((sum, file) => sum + file.bytes, 0),
      digest: digestOf(files),
    };
    await writeFile(
      path.join(options.outDir, 'manifest.json'),
      `${JSON.stringify(manifest, null, 2)}\n`,
    );
    if (cacheDir) await pruneCache(cacheDir, buckets);
    log(`${files.length} files, ${megabytes(manifest.bytes)}, digest ${manifest.digest}`);
    return manifest;
  } finally {
    await pool.close();
    await rm(workDir, { recursive: true, force: true });
  }
}
