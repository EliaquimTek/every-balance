/**
 * Checks a directory against Horizon, with real accounts that nobody chose by hand.
 *
 *   npm run verify -- --network testnet --directory public/testnet --accounts 60
 *
 * Fails when a value differs, or when an account is called complete although Horizon knows
 * another balance. Accounts that cannot be proven are counted, not treated as errors.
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
    seconds: { type: 'string', default: '100' },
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

/** Horizon's answer and the ledger it was true for, or `null` when there is no such thing. */
async function horizon<T>(path: string): Promise<{ body: T; ledger: number } | null> {
  const response = await fetch(servers?.horizon + path, { signal: AbortSignal.timeout(20_000) });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Horizon answered HTTP ${response.status}`);
  const ledger = Number(response.headers.get('latest-ledger'));
  return { body: (await response.json()) as T, ledger };
}

/** Half of the sample was active just now, the other half at random moments of the past. */
async function sampleAccounts(count: number): Promise<string[]> {
  interface Payments {
    _embedded: { records: { from?: string; to?: string; account?: string }[] };
  }
  const root = await horizon<{ history_elder_ledger: number; history_latest_ledger: number }>('/');
  if (!root) throw new Error('Horizon did not answer');
  const { history_elder_ledger: oldest, history_latest_ledger: newest } = root.body;
  const sample = new Set<string>();
  const collect = async (ledger: number, most: number) => {
    const cursor = BigInt(Math.floor(ledger)) << 32n;
    const page = await horizon<Payments>(`/payments?order=desc&limit=100&cursor=${cursor}`);
    let added = 0;
    for (const { from, to, account } of page?.body._embedded.records ?? [])
      for (const id of [from, to, account])
        if (id?.startsWith('G') && added < most && !sample.has(id) && ++added) sample.add(id);
  };
  for (let back = 0; sample.size < count / 2 && back < 20; back++)
    await collect(newest - 10 - back * 500, count / 4);
  for (let tries = 0; sample.size < count && tries < count; tries++)
    await collect(oldest + Math.random() * (newest - oldest), 3);
  // Shuffled, so that running out of time does not leave out one kind of account.
  const accounts = [...sample].slice(0, count);
  for (let i = accounts.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [accounts[i], accounts[j]] = [accounts[j] as string, accounts[i] as string];
  }
  return accounts;
}

interface HorizonBalance {
  asset_type: string;
  asset_code?: string;
  asset_issuer?: string;
  liquidity_pool_id?: string;
  balance: string;
}

const horizonBalances = async (accountId: string) => {
  const account = await horizon<{ balances: HorizonBalance[] }>(`/accounts/${accountId}`);
  if (!account) throw new Error('Closed while it was being checked');
  const balances = new Map(
    account.body.balances.map((line) => [
      line.liquidity_pool_id ??
        (line.asset_type === 'native' ? 'native' : `${line.asset_code}:${line.asset_issuer}`),
      line.balance,
    ]),
  );
  return { balances, ledger: account.ledger };
};

/** Reads again until the answer is at least as new as `ledger`. The servers may lag. */
async function notBefore<T extends { ledger: number }>(ledger: number, read: () => Promise<T>) {
  for (let attempt = 0; attempt < 10; attempt++) {
    const answer = await read();
    if (answer.ledger >= ledger) return answer;
    await new Promise((resolve) => setTimeout(resolve, 1_500));
  }
  throw new Error('One server stayed behind the other');
}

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
  /** The same accounts, asking only for the 199 most held assets, which fit in one request. */
  fixedList: { complete: 0, accountsLosingBalances: 0, accountsLosingMoney: 0 },
  balancesInHorizon: 0,
  balancesFound: 0,
  equalValues: 0,
  /** Values that moved while Horizon was answering, so there is nothing to compare. */
  changedMeanwhile: 0,
  differentValues: 0,
  falselyComplete: 0,
  unread: {} as Record<string, number>,
  /** Accounts left when the time ran out. Public servers limit how fast one can ask. */
  notChecked: 0,
};

const FIXED_LIST_SIZE = 199;
const fixedList = await directory.popularAssets(FIXED_LIST_SIZE);

async function checkFixedList(accountId: string, all: AccountBalances): Promise<void> {
  const result = await getAllBalances(accountId, { rpc, knownAssets: fixedList });
  if (!result.exists) return;
  const seen = ourBalances(result);
  const lost = [...ourBalances(all)].filter(([asset]) => !seen.has(asset));
  if (result.complete) report.fixedList.complete++;
  if (lost.length > 0) report.fixedList.accountsLosingBalances++;
  if (lost.some(([, value]) => Number(value) > 0)) report.fixedList.accountsLosingMoney++;
}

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
  // Horizon is read between two readings of ours, in order of ledgers and not of clocks. A
  // value that is the same before and after but not in Horizon is a real difference.
  const horizonAnswer = await notBefore(result.ledger, () => horizonBalances(accountId));
  const again = await notBefore(horizonAnswer.ledger, async () => {
    const reading = await getAllBalances(accountId, { rpc, directory });
    if (!reading.exists) throw new Error('Closed while it was being checked');
    return reading;
  });
  const theirs = horizonAnswer.balances;
  const before = ourBalances(result);
  const after = ourBalances(again);

  await checkFixedList(accountId, result);

  report.accounts++;
  report.directoryAgeInLedgers = result.ledger - manifest.ledger;
  if (plain.complete) report.completeWithoutCatchUp++;
  if (result.complete) report.complete++;
  report.balancesInHorizon += theirs.size;
  let missing = 0;
  for (const [asset, value] of theirs) {
    const values = [before.get(asset), after.get(asset)];
    if (values.every((mine) => mine === undefined)) missing++;
    else if (values.includes(value)) report.equalValues++;
    else if (values[0] !== values[1]) report.changedMeanwhile++;
    else report.differentValues++;
  }
  report.balancesFound += theirs.size - missing;
  if (result.complete && missing > 0) report.falselyComplete++;
}

const queue = await sampleAccounts(Number(values.accounts));
const deadline = Date.now() + Number(values.seconds) * 1_000;
await Promise.all(
  Array.from({ length: PARALLEL_ACCOUNTS }, async () => {
    for (let accountId = queue.pop(); accountId; accountId = queue.pop()) {
      if (Date.now() > deadline) {
        report.notChecked++;
        continue;
      }
      try {
        await check(accountId);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        report.unread[reason] = (report.unread[reason] ?? 0) + 1;
      }
    }
  }),
);
console.log(JSON.stringify(report, null, 2));
if (values.out) await writeFile(values.out, `${JSON.stringify(report, null, 2)}\n`);
const wrong = report.falselyComplete > 0 || report.differentValues > 0;
if (wrong || report.accounts === 0) process.exitCode = 1;
