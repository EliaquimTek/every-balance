import { bytesToLatin1, fromBase64, latin1ToBytes, toBase64, toHex } from './bytes.ts';
import { type Rpc, RpcError } from './rpc.ts';
import { decodePoolId } from './strkey.ts';
import type { SubentryId } from './subentry.ts';
import { XdrReader, XdrWriter } from './xdr.ts';

/** `SCValType` values from the Stellar protocol. */
const ScValType = { string: 14, symbol: 15, address: 18 } as const;

const WINDOW = 5_000;
const SMALLEST_WINDOW = 300;
const PAGE_SIZE = 1_000;
const MAX_REQUESTS = 40;
const PARALLEL_REQUESTS = 4;
/** RPC answers this when a search would read too many events. */
const PROCESSING_LIMIT = -32001;

interface EventsPage {
  events: { id: string; topic: string[]; txHash: string }[];
  cursor?: string;
}

export interface RecentActivity {
  /** Assets that the account received. */
  assets: SubentryId[];
  /** Hashes of the transactions that the account paid for, newest first. */
  transactions: string[];
  /** Why part of the ledgers could not be searched, or `null` when all of them were. */
  failure: unknown;
}

interface Search {
  start: number;
  /** First ledger that is not searched. */
  end: number;
  cursor?: string;
}

const symbol = (name: string) =>
  toBase64(new XdrWriter().uint32(ScValType.symbol).opaque(latin1ToBytes(name)).finish());

const accountAddress = (publicKey: Uint8Array) =>
  toBase64(new XdrWriter().uint32(ScValType.address).uint32(0).uint32(0).bytes(publicKey).finish());

const FEE = symbol('fee');

/** Asset named by the last topic of a transfer (SEP-11 form), or `null` when there is none. */
function assetOf(topics: string[]): SubentryId | null {
  const last = topics.at(-1);
  if (!last) return null;
  const reader = new XdrReader(fromBase64(last));
  if (reader.uint32() !== ScValType.string) return null;
  const name = bytesToLatin1(reader.opaque());
  return /^[a-zA-Z0-9]{1,12}:G[A-Z2-7]{55}$/.test(name) ? name : null;
}

/**
 * Finds what an account did between two ledgers, from the events that the network emits for
 * every payment and every fee. It covers the time since the directory was built.
 *
 * The search is best effort: it only suggests candidates and never counts as proof.
 */
export async function findRecentActivity(
  rpc: Rpc,
  publicKey: Uint8Array,
  firstLedger: number,
  lastLedger: number,
): Promise<RecentActivity> {
  const address = accountAddress(publicKey);
  const filters = [
    {
      type: 'contract',
      topics: [
        [symbol('transfer'), '*', address, '*'],
        [symbol('mint'), address, '*'], // a payment made by the issuer
        [FEE, address],
      ],
    },
  ];
  const assets = new Set<SubentryId>();
  const fees = new Map<string, string>(); // transaction hash → event ID, which is sortable
  const pending: Search[] = [];
  for (let start = firstLedger; start <= lastLedger; start += WINDOW)
    pending.push({ start, end: Math.min(start + WINDOW, lastLedger + 1) });

  let requests = 0;
  let failure: unknown = null;
  const work = async () => {
    // Newest first: if the budget runs out, the oldest ledgers are the ones left out.
    for (let search = pending.pop(); search; search = pending.pop()) {
      if (requests++ >= MAX_REQUESTS) {
        failure ??= new Error('too many events to search');
        return;
      }
      const { start, end, cursor } = search;
      try {
        const page = await rpc<EventsPage>('getEvents', {
          ...(cursor ? {} : { startLedger: start, endLedger: end }),
          filters,
          pagination: { limit: PAGE_SIZE, ...(cursor ? { cursor } : {}) },
        });
        for (const { id, topic, txHash } of page.events) {
          if (topic[0] === FEE) fees.set(txHash, id);
          const asset = assetOf(topic);
          if (asset) assets.add(asset);
        }
        if (page.events.length === PAGE_SIZE && page.cursor)
          pending.push({ start, end, cursor: page.cursor });
      } catch (error) {
        const tooMuch = error instanceof RpcError && error.code === PROCESSING_LIMIT;
        if (!tooMuch || cursor || end - start <= SMALLEST_WINDOW) {
          failure ??= error;
          continue;
        }
        const middle = Math.floor((start + end) / 2);
        pending.push({ start, end: middle }, { start: middle, end });
      }
    }
  };
  await Promise.all(Array.from({ length: PARALLEL_REQUESTS }, work));
  const newestFirst = [...fees].sort(([, a], [, b]) => (a < b ? 1 : -1));
  return { assets: [...assets], transactions: newestFirst.map(([hash]) => hash), failure };
}

interface TransactionAnswer {
  status: string;
  resultMetaJson?: unknown;
}

/** A new ledger entry in the JSON form that RPC gives to XDR. */
interface CreatedEntry {
  trustline?: { account_id: string; asset: unknown };
  offer?: { seller_id: string; offer_id: string | number };
  data?: { account_id: string; data_name: string };
}

function subentryOf(entry: CreatedEntry, accountId: string): SubentryId | null {
  const { trustline, offer, data } = entry;
  if (offer?.seller_id === accountId) return `offer#${offer.offer_id}`;
  if (data?.account_id === accountId) return `data#${data.data_name}`;
  if (trustline?.account_id !== accountId) return null;
  const asset = trustline.asset as {
    pool_share?: string;
    credit_alphanum4?: { asset_code: string; issuer: string };
    credit_alphanum12?: { asset_code: string; issuer: string };
  };
  const pool = asset.pool_share && decodePoolId(asset.pool_share);
  if (pool) return `pool#${toHex(pool)}`;
  const credit = asset.credit_alphanum4 ?? asset.credit_alphanum12;
  return credit ? `${credit.asset_code}:${credit.issuer}` : null;
}

/** Lists the subentries that a transaction created for an account. */
export async function subentriesCreatedIn(
  rpc: Rpc,
  hash: string,
  accountId: string,
): Promise<SubentryId[]> {
  const params = { hash, xdrFormat: 'json' };
  const { resultMetaJson } = await rpc<TransactionAnswer>('getTransaction', params);
  const found: SubentryId[] = [];
  // The layout around the changes depends on the protocol version, the changes do not.
  const visit = (value: unknown): void => {
    if (typeof value !== 'object' || value === null) return;
    const created = (value as { created?: { data?: CreatedEntry } }).created?.data;
    const id = created && subentryOf(created, accountId);
    if (id) found.push(id);
    else for (const child of Object.values(value)) visit(child);
  };
  visit(resultMetaJson);
  return found;
}
