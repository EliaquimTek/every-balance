import {
  ASSETS_PER_TABLE,
  decodeShard,
  FORMAT_VERSION,
  recordId,
  shardName,
} from './directory-format.ts';
import { decodeAccountId } from './strkey.ts';
import type { SubentryId } from './subentry.ts';

export interface DirectoryAnswer {
  /** Ledger the answer was true for. Anything newer has to be discovered some other way. */
  ledger: number;
  subentries: SubentryId[];
}

/**
 * Suggests what an account may hold. It is never trusted: its answers are only questions
 * for the ledger, and the account's own counter tells whether something was left out.
 */
export type Directory = (accountId: string) => Promise<DirectoryAnswer>;

/** `manifest.json`, the only file of a directory that changes in place. */
export interface Manifest {
  version: number;
  network: string;
  networkPassphrase: string;
  /** Ledger of the archive snapshot. The files live in a folder with this name. */
  ledger: number;
  builtAt: string;
  accounts: number;
  subentries: number;
  assets: number;
  bytes: number;
  /** SHA-256 over every file, so anybody can rebuild the directory and compare. */
  digest: string;
}

export interface StaticDirectoryOptions {
  fetch?: typeof fetch;
  /** Milliseconds before a request is abandoned. Default: 20 000. */
  timeout?: number;
}

class HttpError extends Error {
  override name = 'HttpError';
  readonly status: number;

  constructor(status: number, url: string) {
    super(`The directory answered HTTP ${status} for ${url}`);
    this.status = status;
  }
}

export interface StaticDirectory extends Directory {
  manifest(): Promise<Manifest>;
  /** The most held assets of the network, most popular first. At most 512. */
  popularAssets(count: number): Promise<SubentryId[]>;
}

/**
 * Client for a directory published as static files.
 *
 * It downloads the shard shared by every account with the same first 12 bits, so the host
 * never learns which account was looked up.
 */
export function staticDirectory(
  baseUrl: string,
  options: StaticDirectoryOptions = {},
): StaticDirectory {
  const base = baseUrl.replace(/\/+$/, '');
  const request = options.fetch ?? globalThis.fetch.bind(globalThis);
  const timeout = options.timeout ?? 20_000;
  const assetTables = new Map<string, Promise<string[]>>();
  let current: Promise<Manifest> | undefined;

  const get = async (path: string, init: RequestInit = {}) => {
    const url = `${base}/${path}`;
    const response = await request(url, { ...init, signal: AbortSignal.timeout(timeout) });
    if (!response.ok) throw new HttpError(response.status, url);
    return response;
  };

  const loadManifest = async (): Promise<Manifest> => {
    const manifest: Manifest = await (await get('manifest.json', { cache: 'no-cache' })).json();
    if (manifest.version !== FORMAT_VERSION)
      throw new Error(`Unsupported directory version ${manifest.version}`);
    return manifest;
  };

  const manifest = (): Promise<Manifest> => {
    if (!current) {
      const loading = loadManifest();
      current = loading;
      loading.catch(() => {
        if (current === loading) current = undefined; // a failure must not be cached
      });
    }
    return current;
  };

  const assetTable = (path: string): Promise<string[]> => {
    let table = assetTables.get(path);
    if (!table) {
      table = get(path).then((response) => response.json());
      assetTables.set(path, table);
      table.catch(() => assetTables.delete(path));
    }
    return table;
  };

  const read = async (publicKey: Uint8Array): Promise<DirectoryAnswer> => {
    const { ledger } = await manifest();
    const shard = await get(`${ledger}/accounts/${shardName(publicKey)}.bin`);
    const id = recordId(publicKey);
    const subentries: SubentryId[] = [];
    for (const record of decodeShard(new Uint8Array(await shard.arrayBuffer()))) {
      if (record.id !== id) continue;
      const tables = new Map<number, string[]>();
      const needed = new Set(record.assets.map((index) => Math.floor(index / ASSETS_PER_TABLE)));
      await Promise.all(
        [...needed].map(async (table) => {
          tables.set(table, await assetTable(`${ledger}/assets/${table}.json`));
        }),
      );
      for (const index of record.assets) {
        const name = tables.get(Math.floor(index / ASSETS_PER_TABLE))?.[index % ASSETS_PER_TABLE];
        if (name === undefined) throw new RangeError(`The directory has no asset ${index}`);
        subentries.push(name);
      }
      for (const offer of record.offers) subentries.push(`offer#${offer}`);
      for (const name of record.dataNames) subentries.push(`data#${name}`);
      break;
    }
    return { ledger, subentries };
  };

  const directory = async (accountId: string): Promise<DirectoryAnswer> => {
    const publicKey = decodeAccountId(accountId);
    try {
      return await read(publicKey);
    } catch (error) {
      // The files of an older build disappear when a new one is published: start over once.
      if (!(error instanceof HttpError) || error.status !== 404) throw error;
      current = undefined;
      return read(publicKey);
    }
  };

  const popularAssets = async (count: number): Promise<SubentryId[]> => {
    const { ledger } = await manifest();
    return (await assetTable(`${ledger}/assets/0.json`)).slice(0, count);
  };

  return Object.assign(directory, { manifest, popularAssets });
}
