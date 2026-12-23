/**
 * Checks a directory against Horizon, with real accounts that nobody chose by hand.
 *
 *   npm run verify -- --network testnet --directory public/testnet --accounts 60
 *
 * Fails when an account is called complete although Horizon knows another balance, which
 * must never happen. Accounts that cannot be proven are counted, not treated as errors.
 */
import { writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { type AccountBalances, createRpc, getAllBalances, staticDirectory } from '../src/index.ts';
import { folderFetch, LOCAL_ORIGIN } from './folder-fetch.ts';

const SERVERS: Record<string, { horizon: string; rpc: string }> = {
  mainnet: { horizon: 'https://horizon.stellar.org', rpc: 'https://mainnet.sorobanrpc.com' },
  testnet: {
    horizon: 'https://horizon-testnet.stellar.org',
    rpc: 'https://soroban-testnet.stellar.org',
  },
};
const PARALLEL_ACCOUNTS = 3;

const { values } = parseArgs({
  options: {
    network: { type: 'string', default: 'testnet' },
    directory: { type: 'string' },
    accounts: { type: 'string', default: '60' },
    rpc: { type: 'string' },
    out: { type: 'string' },
  },
});
const servers = SERVERS[values.network];
if (!servers) throw new Error(`Unknown network: ${values.network}`);
const source = values.directory ?? `public/${values.network}`;
const directory = source.startsWith('http')
  ? staticDirectory(source)
  : staticDirectory(LOCAL_ORIGIN, { fetch: folderFetch(source) });
const rpc = createRpc(values.rpc ?? servers.rpc, { retries: 6 });

async function horizon<T>(path: string): Promise<T | null> {
  const response = await fetch(servers?.horizon + path, { signal: AbortSignal.timeout(20_000) });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Horizon answered HTTP ${response.status}`);
  return (await response.json()) as T;
}

/** Half of the sample was active just now, the other half at random moments of the past. */
async function sampleAccounts(count: number): Promise<string[]> {
  interface Payments {
    _embedded: { records: { from?: string; to?: string; account?: string }[] };
  }
  const root = await horizon<{ history_elder_ledger: number; history_latest_ledger: number }>('/');
  if (!root) throw new Error('Horizon did not answer');
  const { history_elder_ledger: oldest, history_latest_ledger: newest } = root;
  const sample = new Set<string>();
  const collect = async (ledger: number, most: number) => {
    const cursor = BigInt(Math.floor(ledger)) << 32n;
    const page = await horizon<Payments>(`/payments?order=desc&limit=100&cursor=${cursor}`);
    let added = 0;
    for (const { from, to, account } of page?._embedded.records ?? [])
      for (const id of [from, to, account])
        if (id?.startsWith('G') && added < most && !sample.has(id) && ++added) sample.add(id);
  };
  for (let back = 0; sample.size < count / 2 && back < 20; back++)
    await collect(newest - 10 - back * 500, count / 4);
  for (let tries = 0; sample.size < count && tries < count; tries++)
    await collect(oldest + Math.random() * (newest - oldest), 3);
  return [...sample].slice(0, count);
}

interface HorizonBalance {
  asset_type: string;
  asset_code?: string;
  asset_issuer?: string;
  liquidity_pool_id?: string;
  balance: string;
}

const horizonBalances = async (accountId: string): Promise<Map<string, string> | null> => {
  const account = await horizon<{ balances: HorizonBalance[] }>(`/accounts/${accountId}`);
  if (!account) return null;
  return new Map(
    account.balances.map((line) => [
      line.liquidity_pool_id ??
        (line.asset_type === 'native' ? 'native' : `${line.asset_code}:${line.asset_issuer}`),
      line.balance,
    ]),
  );
};

const ourBalances = (result: AccountBalances): Map<string, string> =>
  new Map([
    ['native', result.native.amount],
    ...result.balances.map((line): [string, string] => [
      line.type === 'asset' ? line.asset : line.poolId,
      line.amount,
    ]),
  ]);

const manifest = await directory.manifest();
const report = {
  network: values.network,
  checkedAt: new Date().toISOString(),
  directoryLedger: manifest.ledger,
  directoryAgeInLedgers: 0,
  accounts: 0,
  closedAccounts: 0,
  complete: 0,
  completeWithoutCatchUp: 0,
  balancesInHorizon: 0,
  balancesFound: 0,
  equalValues: 0,
  /** Differences that remain after reading both sides again. */
  differentValues: 0,
  falselyComplete: 0,
  unread: {} as Record<string, number>,
};

async function check(accountId: string): Promise<void> {
  const plain = await getAllBalances(accountId, { rpc, directory, catchUp: false });
  if (!plain.exists) {
    report.closedAccounts++;
    return;
  }
  let result = plain;
  if (!plain.complete) {
    const again = await getAllBalances(accountId, { rpc, directory });
    if (again.exists) result = again;
  }
  let theirs = await horizonBalances(accountId);
  let ours = ourBalances(result);
  const differs = () => [...(theirs ?? [])].some(([asset, value]) => ours.get(asset) !== value);
  // Active accounts change between the two answers, so a difference gets two more chances.
  for (let attempt = 0; attempt < 2 && differs(); attempt++) {
    const again = await getAllBalances(accountId, { rpc, directory });
    if (!again.exists) break;
    result = again;
    ours = ourBalances(again);
    theirs = await horizonBalances(accountId);
  }
  if (!theirs) throw new Error('Closed while it was being checked');

  report.accounts++;
  report.directoryAgeInLedgers = result.ledger - manifest.ledger;
  if (plain.complete) report.completeWithoutCatchUp++;
  if (result.complete) report.complete++;
  report.balancesInHorizon += theirs.size;
  let missing = 0;
  for (const [asset, value] of theirs) {
    const mine = ours.get(asset);
    if (mine === undefined) missing++;
    else if (mine === value) report.equalValues++;
    else report.differentValues++;
  }
  report.balancesFound += theirs.size - missing;
  if (result.complete && missing > 0) report.falselyComplete++;
}

const queue = await sampleAccounts(Number(values.accounts));
await Promise.all(
  Array.from({ length: PARALLEL_ACCOUNTS }, async () => {
    for (let accountId = queue.pop(); accountId; accountId = queue.pop())
      try {
        await check(accountId);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        report.unread[reason] = (report.unread[reason] ?? 0) + 1;
      }
  }),
);
console.log(JSON.stringify(report, null, 2));
if (values.out) await writeFile(values.out, `${JSON.stringify(report, null, 2)}\n`);
if (report.falselyComplete > 0 || report.accounts === 0) process.exitCode = 1;
