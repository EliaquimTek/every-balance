import { fromBase64, toBase64 } from './bytes.ts';
import type { Directory, DirectoryAnswer } from './directory.ts';
import { type AccountEntry, decodeLedgerEntry, type TrustlineEntry } from './ledger-entry.ts';
import { findRecentActivity, subentriesCreatedIn } from './recent-activity.ts';
import type { Rpc } from './rpc.ts';
import { decodeAccountId } from './strkey.ts';
import { accountLedgerKey, type SubentryId, subentryLedgerKey } from './subentry.ts';

/** `getLedgerEntries` accepts 200 keys. One is always the account itself. */
const KEYS_PER_REQUEST = 199;
/** An account can own 1000 subentries. More candidates than this are not a serious answer. */
const MAX_CANDIDATES = 4_000;
const MAX_READS = 4;
/** `getEvents` only remembers about seven days. */
const EVENT_RETENTION = 120_000;
/**
 * Own transactions read to find new entries. It fits in the burst that public servers allow.
 * Only accounts that never stop trading need more.
 */
const MAX_TRANSACTIONS = 40;
const TRANSACTIONS_PER_ROUND = 10;

export interface GetAllBalancesOptions {
  rpc: Rpc;
  /** Where to look for what the account holds. Without it, only `knownAssets` are tried. */
  directory?: Directory;
  /** Assets that your app already knows, as `CODE:ISSUER`. They fill gaps in the directory. */
  knownAssets?: Iterable<string>;
  /**
   * When something is missing, look for entries that are newer than the directory in the
   * recent payments and transactions of the account. Default: `true`.
   */
  catchUp?: boolean;
}

interface Amounts {
  /** Balance with seven decimals, like Horizon shows it. */
  amount: string;
  /** Balance in the smallest unit: 1 unit = 0.0000001. */
  units: bigint;
  buyingLiabilities: bigint;
  sellingLiabilities: bigint;
}

export interface AssetBalance extends Amounts {
  type: 'asset';
  /** `CODE:ISSUER` */
  asset: string;
  code: string;
  issuer: string;
  limit: bigint;
  authorized: boolean;
}

export interface PoolSharesBalance extends Amounts {
  type: 'poolShares';
  poolId: string;
  limit: bigint;
  authorized: boolean;
}

export type Balance = AssetBalance | PoolSharesBalance;

/** Both sides of the proof: what the ledger counts and what was found. */
export interface EntryCount {
  /** The account's own counter (`numSubEntries`). */
  expected: number;
  /** `signers + trustlines + 2 * poolShares + offers + data` */
  found: number;
  signers: number;
  /** Trustlines to issued assets. */
  trustlines: number;
  poolShares: number;
  offers: number;
  data: number;
}

export interface AccountBalances {
  exists: true;
  accountId: string;
  /**
   * `true` when the entries found add up to the account's own counter: no trustline is
   * missing. `false` means that something exists that could not be named.
   */
  complete: boolean;
  /** How many entries are still unnamed. A liquidity pool trustline counts as two. */
  missing: number;
  entries: EntryCount;
  /** Ledger that these values are true for. */
  ledger: number;
  native: Amounts;
  balances: Balance[];
  /** Ledger of the directory, or `null` when there was no answer from it. */
  directoryLedger: number | null;
  /** Why a source of candidates failed. The balances above are still valid. */
  warnings: string[];
}

export interface NoAccount {
  exists: false;
  accountId: string;
  ledger: number;
}

/** Formats an amount in the smallest unit with seven decimals. */
export function formatUnits(units: bigint): string {
  const digits = units.toString().padStart(8, '0');
  return `${digits.slice(0, -7)}.${digits.slice(-7)}`;
}

interface EntriesResult {
  latestLedger: number;
  entries: { key: string; xdr: string; lastModifiedLedgerSeq: number }[] | null;
}

interface Snapshot {
  ledger: number;
  account: AccountEntry | null;
  trustlines: TrustlineEntry[];
  entries: EntryCount;
  /** Whether everything was true at the same ledger. */
  consistent: boolean;
}

/**
 * Reads the account and the candidates. Large accounts need several requests, which may be
 * answered at different ledgers. The result still is one consistent picture when the account
 * entry did not change between answers (adding or removing a subentry always changes it) and
 * no value is newer than the oldest answer.
 */
async function readOnce(
  rpc: Rpc,
  publicKey: Uint8Array,
  candidates: Uint8Array[],
): Promise<Snapshot> {
  const accountKey = toBase64(accountLedgerKey(publicKey));
  const keys = candidates.map(toBase64);
  const batches: string[][] = [];
  do batches.push([accountKey, ...keys.splice(0, KEYS_PER_REQUEST)]);
  while (keys.length > 0);

  const answers = await Promise.all(
    batches.map((batch) => rpc<EntriesResult>('getLedgerEntries', { keys: batch })),
  );
  const ledger = Math.min(...answers.map((answer) => answer.latestLedger));
  const requested = new Set(batches.flat());
  const seen = new Set<string>();
  const accountVersions = new Set<number | null>();
  const entries = { signers: 0, trustlines: 0, poolShares: 0, offers: 0, data: 0 };
  const trustlines: TrustlineEntry[] = [];
  let account: AccountEntry | null = null;
  let consistent = true;

  for (const answer of answers) {
    const found = answer.entries ?? [];
    accountVersions.add(
      found.find((entry) => entry.key === accountKey)?.lastModifiedLedgerSeq ?? null,
    );
    for (const { key, xdr, lastModifiedLedgerSeq } of found) {
      if (!requested.has(key) || seen.has(key)) continue;
      seen.add(key);
      if (lastModifiedLedgerSeq > ledger) consistent = false;
      const entry = decodeLedgerEntry(fromBase64(xdr));
      if (entry.type === 'account') {
        account = entry;
        entries.signers = entry.signerCount;
      } else if (entry.type === 'trustline') {
        trustlines.push(entry);
        entries[entry.asset.startsWith('pool#') ? 'poolShares' : 'trustlines']++;
      } else {
        entries[entry.type === 'offer' ? 'offers' : 'data']++;
      }
    }
  }
  if (accountVersions.size > 1) consistent = false;
  const { signers, poolShares, offers, data } = entries;
  const found = signers + entries.trustlines + 2 * poolShares + offers + data;
  const expected = account?.subentryCount ?? 0;
  return { ledger, account, trustlines, entries: { expected, found, ...entries }, consistent };
}

async function readSnapshot(
  rpc: Rpc,
  publicKey: Uint8Array,
  candidates: Uint8Array[],
): Promise<Snapshot> {
  let snapshot = await readOnce(rpc, publicKey, candidates);
  for (let read = 1; !snapshot.consistent && read < MAX_READS; read++)
    snapshot = await readOnce(rpc, publicKey, candidates);
  return snapshot;
}

function toBalance(entry: TrustlineEntry): Balance {
  const { asset, balance, limit, authorized, buyingLiabilities, sellingLiabilities } = entry;
  const common = {
    amount: formatUnits(balance),
    units: balance,
    limit,
    authorized,
    buyingLiabilities,
    sellingLiabilities,
  };
  if (asset.startsWith('pool#')) return { type: 'poolShares', poolId: asset.slice(5), ...common };
  const [code = '', issuer = ''] = asset.split(':');
  return { type: 'asset', asset, code, issuer, ...common };
}

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Lists every classic balance of a Stellar account and proves whether the list is complete.
 *
 * The directory proposes what to look for, Stellar RPC gives the current values, and the
 * counter that the ledger keeps in every account proves that nothing was left out.
 */
export async function getAllBalances(
  accountId: string,
  options: GetAllBalancesOptions,
): Promise<AccountBalances | NoAccount> {
  const { rpc, directory, knownAssets = [], catchUp = true } = options;
  const publicKey = decodeAccountId(accountId);
  const warnings: string[] = [];
  const candidates = new Map<SubentryId, Uint8Array>();

  for (const asset of knownAssets)
    if (asset !== 'native') candidates.set(asset, subentryLedgerKey(publicKey, asset));

  let answer: DirectoryAnswer | null = null;
  try {
    answer = directory ? await directory(accountId) : null;
  } catch (error) {
    warnings.push(`Directory unavailable: ${reason(error)}`);
  }
  /** Adds candidates from outside. Malformed ones are skipped; the counter will notice. */
  const propose = (ids: SubentryId[]): boolean => {
    const before = candidates.size;
    for (const id of ids.slice(0, MAX_CANDIDATES)) {
      if (candidates.has(id)) continue;
      try {
        candidates.set(id, subentryLedgerKey(publicKey, id));
      } catch {}
    }
    return candidates.size > before;
  };
  propose(answer?.subentries ?? []);

  let snapshot = await readSnapshot(rpc, publicKey, [...candidates.values()]);
  if (!snapshot.account) return { exists: false, accountId, ledger: snapshot.ledger };

  const isShort = () => snapshot.entries.found < snapshot.entries.expected;
  const retry = async (ids: SubentryId[]) => {
    if (propose(ids)) snapshot = await readSnapshot(rpc, publicKey, [...candidates.values()]);
  };
  if (catchUp && answer && isShort()) {
    try {
      const first = Math.max(answer.ledger + 1, snapshot.ledger - EVENT_RETENTION);
      const recent = await findRecentActivity(rpc, publicKey, first, snapshot.ledger);
      await retry(recent.assets);
      const { transactions } = recent;
      for (let i = 0; isShort() && i < transactions.length; i += TRANSACTIONS_PER_ROUND) {
        if (i >= MAX_TRANSACTIONS) throw new Error('the account has too many transactions');
        const round = transactions.slice(i, i + TRANSACTIONS_PER_ROUND);
        const created = round.map((hash) => subentriesCreatedIn(rpc, hash, accountId));
        await retry((await Promise.all(created)).flat());
      }
      if (recent.failure && isShort()) throw recent.failure;
    } catch (error) {
      warnings.push(`Recent activity incomplete: ${reason(error)}`);
    }
    if (!snapshot.account) return { exists: false, accountId, ledger: snapshot.ledger };
  }

  const { account, trustlines, entries, consistent, ledger } = snapshot;
  if (!consistent) warnings.push('The account kept changing while it was being read');
  return {
    exists: true,
    accountId,
    complete: consistent && entries.found === entries.expected,
    missing: Math.max(0, entries.expected - entries.found),
    entries,
    ledger,
    native: {
      amount: formatUnits(account.balance),
      units: account.balance,
      buyingLiabilities: account.buyingLiabilities,
      sellingLiabilities: account.sellingLiabilities,
    },
    balances: trustlines.map(toBalance),
    directoryLedger: answer?.ledger ?? null,
    warnings,
  };
}
