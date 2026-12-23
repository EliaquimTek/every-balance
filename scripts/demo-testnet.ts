/**
 * The whole problem in one minute, on Testnet: `npm run demo`.
 *
 * It creates two throwaway accounts, issues an asset that no wallet has on its list, and
 * looks at the holder in three ways. The keys only live in memory and are never printed.
 */
import {
  Asset,
  BASE_FEE,
  Keypair,
  Networks,
  Operation,
  rpc as stellarRpc,
  TransactionBuilder,
  type xdr,
} from '@stellar/stellar-sdk';
import {
  type AccountBalances,
  createRpc,
  type Directory,
  getAllBalances,
  staticDirectory,
} from '../src/index.ts';

const RPC_URL = 'https://soroban-testnet.stellar.org';
const DIRECTORY_URL = process.argv[2] ?? 'https://eliaquimtek.github.io/every-balance/testnet';
/** The issuer of USDC on Testnet: an asset that every wallet knows. */
const USDC = 'USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';

const server = new stellarRpc.Server(RPC_URL);
const issuer = Keypair.random();
const holder = Keypair.random();
const hometown = new Asset('HOMETOWN', issuer.publicKey());

async function submit(signer: Keypair, ...operations: xdr.Operation[]): Promise<string> {
  const account = await server.getAccount(signer.publicKey());
  const builder = new TransactionBuilder(account, {
    fee: String(Number(BASE_FEE) * 10),
    networkPassphrase: Networks.TESTNET,
  });
  for (const operation of operations) builder.addOperation(operation);
  const transaction = builder.setTimeout(60).build();
  transaction.sign(signer);
  const { hash } = await server.sendTransaction(transaction);
  const { status } = await server.pollTransaction(hash);
  if (status !== 'SUCCESS') throw new Error(`Transaction ${hash} ended as ${status}`);
  return hash;
}

function print(title: string, result: AccountBalances): void {
  const names = ['XLM', ...result.balances.map((b) => (b.type === 'asset' ? b.code : 'pool'))];
  const verdict = result.complete ? 'complete' : `${result.missing} missing`;
  const { found, expected } = result.entries;
  console.log(`${title}\n  ${names.join(', ')}: ${found} of ${expected} entries, ${verdict}\n`);
}

console.log('Creating two accounts...');
await Promise.all([issuer, holder].map((key) => server.fundAddress(key.publicKey())));
const opened = await submit(
  holder,
  Operation.changeTrust({ asset: new Asset('USDC', USDC.slice(5)) }),
  Operation.changeTrust({ asset: hometown }),
);
const paid = await submit(
  issuer,
  Operation.payment({ destination: holder.publicKey(), asset: hometown, amount: '250' }),
);
const explorer = 'https://stellar.expert/explorer/testnet';
console.log(`Holder:             ${explorer}/account/${holder.publicKey()}`);
console.log(`Trustlines opened:  ${explorer}/tx/${opened}`);
console.log(`250 HOMETOWN paid:  ${explorer}/tx/${paid}\n`);

const rpc = createRpc(RPC_URL);
const directory = staticDirectory(DIRECTORY_URL);
const lying: Directory = async (accountId) => {
  const { ledger, subentries } = await directory(accountId);
  return { ledger, subentries: subentries.filter((id) => !id.startsWith('HOMETOWN')) };
};
const look = async (title: string, options: Parameters<typeof getAllBalances>[1]) => {
  const result = await getAllBalances(holder.publicKey(), options);
  if (!result.exists) throw new Error('The account disappeared');
  print(title, result);
};
await look('A wallet with a fixed list of assets:', { rpc, knownAssets: [USDC] });
await look('Every Balance:', { rpc, directory, knownAssets: [USDC] });
await look('Every Balance, with a directory that hides HOMETOWN:', {
  rpc,
  directory: lying,
  knownAssets: [USDC],
  catchUp: false,
});
