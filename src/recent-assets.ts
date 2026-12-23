import { bytesToLatin1, fromBase64, latin1ToBytes, toBase64 } from './bytes.ts';
import { type Rpc, RpcError } from './rpc.ts';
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
  events: { topic: string[] }[];
  cursor?: string;
}

export interface RecentAssets {
  assets: SubentryId[];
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
 * Finds assets that an account received between two ledgers, from the events that the
 * network emits for every payment. It covers the time since the directory was built.
 *
 * The search is best effort. Trustlines that never received a payment leave no event, so
 * the result only adds candidates and never counts as proof.
 */
export async function findRecentAssets(
  rpc: Rpc,
  publicKey: Uint8Array,
  firstLedger: number,
  lastLedger: number,
): Promise<RecentAssets> {
  const address = accountAddress(publicKey);
  const filters = [
    {
      type: 'contract',
      topics: [
        [symbol('transfer'), '*', address, '*'],
        [symbol('mint'), address, '*'], // a payment made by the issuer
      ],
    },
  ];
  const found = new Set<SubentryId>();
  const pending: Search[] = [];
  for (let start = firstLedger; start <= lastLedger; start += WINDOW)
    pending.push({ start, end: Math.min(start + WINDOW, lastLedger + 1) });

  let requests = 0;
  let failure: unknown = null;
  const work = async () => {
    // Newest first: if the budget runs out, the oldest ledgers are the ones left out.
    for (let search = pending.pop(); search; search = pending.pop()) {
      if (requests++ >= MAX_REQUESTS) {
        failure ??= new Error('too many payments to search');
        return;
      }
      const { start, end, cursor } = search;
      try {
        const page = await rpc<EventsPage>('getEvents', {
          ...(cursor ? {} : { startLedger: start, endLedger: end }),
          filters,
          pagination: { limit: PAGE_SIZE, ...(cursor ? { cursor } : {}) },
        });
        for (const event of page.events) {
          const asset = assetOf(event.topic);
          if (asset) found.add(asset);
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
  return { assets: [...found], failure };
}
