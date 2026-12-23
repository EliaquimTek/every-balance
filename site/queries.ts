/** What the page asks the network, apart from the library itself. */
import { fromBase64, toBase64 } from '../src/bytes.ts';
import type { AccountBalances, Directory } from '../src/index.ts';
import { encodeAccountId } from '../src/strkey.ts';
import { readAccount } from '../src/subentry.ts';
import { XdrReader } from '../src/xdr.ts';
import type { NetworkName, Servers } from './servers.ts';

/** How many assets fit in one RPC request, next to the account itself. */
export const FIXED_LIST_SIZE = 199;

/** The most held assets of the network, like a wallet with a fixed list would ship. */
export async function popularAssets(network: NetworkName, servers: Servers): Promise<string[]> {
  const { ledger } = await servers.directory.manifest();
  const response = await fetch(new URL(`${network}/${ledger}/assets/0.json`, document.baseURI));
  if (!response.ok) throw new Error('The list of popular assets is not available');
  return ((await response.json()) as string[]).slice(0, FIXED_LIST_SIZE);
}

/** Any account that received a payment in the last few ledgers. */
export async function activeAccount({ rpc }: Servers): Promise<string> {
  const transfer = toBase64(
    Uint8Array.from([0, 0, 0, 15, 0, 0, 0, 8, ...new TextEncoder().encode('transfer')]),
  );
  const { latestLedger } = await rpc<{ latestLedger: number }>('getHealth', {});
  const { events } = await rpc<{ events: { topic: string[] }[] }>('getEvents', {
    startLedger: latestLedger - 20,
    filters: [{ type: 'contract', topics: [[transfer, '*', '*', '*']] }],
    pagination: { limit: 1_000 },
  });
  const accounts = new Set<string>();
  for (const { topic } of events) {
    const reader = new XdrReader(fromBase64(topic[2] ?? ''));
    const isAddress = reader.uint32() === 18;
    const isAccount = reader.uint32() === 0;
    if (isAddress && isAccount) accounts.add(encodeAccountId(readAccount(reader)));
  }
  const choices = [...accounts];
  const choice = choices[Math.floor(Math.random() * choices.length)];
  if (!choice) throw new Error('Nobody received a payment just now. Try again.');
  return choice;
}

export interface HorizonAnswer {
  onlyInHorizon: number;
  onlyHere: number;
  total: number;
}

export async function compareWithHorizon(
  account: AccountBalances,
  servers: Servers,
): Promise<HorizonAnswer> {
  const response = await fetch(`${servers.horizon}/accounts/${account.accountId}`);
  if (!response.ok) throw new Error(`Horizon answered HTTP ${response.status}`);
  const { balances } = (await response.json()) as {
    balances: {
      asset_type: string;
      asset_code?: string;
      asset_issuer?: string;
      liquidity_pool_id?: string;
    }[];
  };
  const theirs = new Set(
    balances.map(
      (line) =>
        line.liquidity_pool_id ??
        (line.asset_type === 'native' ? 'native' : `${line.asset_code}:${line.asset_issuer}`),
    ),
  );
  const ours = new Set([
    'native',
    ...account.balances.map((line) => (line.type === 'asset' ? line.asset : line.poolId)),
  ]);
  return {
    onlyInHorizon: [...theirs].filter((asset) => !ours.has(asset)).length,
    onlyHere: [...ours].filter((asset) => !theirs.has(asset)).length,
    total: theirs.size,
  };
}

/** The same directory, except that it never mentions one entry. */
export const lyingDirectory =
  (directory: Directory, hidden: string): Directory =>
  async (accountId) => {
    const answer = await directory(accountId);
    return { ...answer, subentries: answer.subentries.filter((id) => id !== hidden) };
  };
