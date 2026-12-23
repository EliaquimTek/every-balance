/**
 * An in-memory ledger that answers like Stellar RPC. It is written with the official SDK
 * and shares no code with the library, so both cannot be wrong in the same way.
 */
import { randomBytes } from 'node:crypto';
import { Address, Asset, nativeToScVal, StrKey, xdr } from '@stellar/stellar-sdk';
import { type Rpc, RpcError } from '../../src/rpc.ts';

export const randomAccountId = (): string => StrKey.encodeEd25519PublicKey(randomBytes(32));

const publicKeyOf = (accountId: string) =>
  xdr.PublicKey.publicKeyTypeEd25519(StrKey.decodeEd25519PublicKey(accountId));

interface Line {
  /** `CODE:ISSUER`, or 64 hex digits for a pool. */
  asset: string;
  balance?: bigint;
  authorized?: boolean;
  /** Buying and selling liabilities. */
  liabilities?: [bigint, bigint];
}

export interface FakeAccount {
  balance?: bigint;
  signers?: xdr.SignerKey[];
  lines?: Line[];
  offers?: number[];
  data?: string[];
  liabilities?: [bigint, bigint];
  homeDomain?: string;
  inflationDestination?: string;
}

interface Payment {
  ledger: number;
  to: string;
  asset: string;
  /** Payments made by the issuer are `mint` events. */
  from?: string;
}

function trustlineAsset(asset: string): xdr.TrustLineAsset {
  if (/^[0-9a-f]{64}$/.test(asset))
    return xdr.TrustLineAsset.assetTypePoolShare(new xdr.PoolId(Buffer.from(asset, 'hex')));
  const [code = '', issuer = ''] = asset.split(':');
  return new Asset(code, issuer).toTrustLineXDRObject();
}

const liabilitiesOf = ([buying, selling]: [bigint, bigint]) =>
  new xdr.Liabilities({ buying, selling });

function accountData(accountId: string, account: FakeAccount): xdr.LedgerEntryData {
  const { signers = [], lines = [], offers = [], data = [] } = account;
  const pools = lines.filter((line) => !line.asset.includes(':')).length;
  return xdr.LedgerEntryData.account(
    new xdr.AccountEntry({
      accountId: publicKeyOf(accountId),
      balance: account.balance ?? 100_000_000n,
      seqNum: 1n,
      numSubEntries: signers.length + lines.length + pools + offers.length + data.length,
      inflationDest: account.inflationDestination
        ? publicKeyOf(account.inflationDestination)
        : null,
      flags: 0,
      homeDomain: account.homeDomain ?? '',
      thresholds: Buffer.from([1, 0, 0, 0]),
      signers: signers.map((key) => new xdr.Signer({ key, weight: 1 })),
      ext: account.liabilities
        ? xdr.AccountEntryExt.v1(
            new xdr.AccountEntryExtensionV1({
              liabilities: liabilitiesOf(account.liabilities),
              ext: xdr.AccountEntryExtensionV1Ext.v0(),
            }),
          )
        : xdr.AccountEntryExt.v0(),
    }),
  );
}

function trustlineData(accountId: string, line: Line): xdr.LedgerEntryData {
  return xdr.LedgerEntryData.trustline(
    new xdr.TrustLineEntry({
      accountId: publicKeyOf(accountId),
      asset: trustlineAsset(line.asset),
      balance: line.balance ?? 10_000_000n,
      limit: 9_223_372_036_854_775_807n,
      flags: (line.authorized ?? true) ? 1 : 0,
      ext: line.liabilities
        ? xdr.TrustLineEntryExt.v1(
            new xdr.TrustLineEntryV1({
              liabilities: liabilitiesOf(line.liabilities),
              ext: xdr.TrustLineEntryV1Ext.v0(),
            }),
          )
        : xdr.TrustLineEntryExt.v0(),
    }),
  );
}

/** A transaction paid by an account, with the entries that it created. */
interface Transaction {
  ledger: number;
  from: string;
  created: object[];
}

/** New entries in the JSON form of RPC, as recorded from a real `getTransaction` answer. */
export const created = {
  asset: (accountId: string, name: string) => {
    const [asset_code = '', issuer] = name.split(':');
    const kind = asset_code.length > 4 ? 'credit_alphanum12' : 'credit_alphanum4';
    return { trustline: { account_id: accountId, asset: { [kind]: { asset_code, issuer } } } };
  },
  pool: (accountId: string, hex: string) => {
    const pool_share = StrKey.encodeLiquidityPool(Buffer.from(hex, 'hex'));
    return { trustline: { account_id: accountId, asset: { pool_share } } };
  },
  offer: (accountId: string, id: number) => ({
    offer: { seller_id: accountId, offer_id: String(id) },
  }),
  data: (accountId: string, name: string) => ({
    data: { account_id: accountId, data_name: name },
  }),
};

const hashOf = (index: number) => index.toString(16).padStart(64, '0');

export class FakeLedger {
  ledger = 1_000;
  payments: Payment[] = [];
  transactions: Transaction[] = [];
  requests: { method: string; params: { keys?: string[]; [name: string]: unknown } }[] = [];
  /** Searches over more ledgers than this fail, like on a busy public server. */
  searchLimit = Number.POSITIVE_INFINITY;
  /** Runs before every answer, to change the ledger between two requests. */
  beforeAnswer: (request: number) => void = () => {};
  readonly #entries = new Map<string, { xdr: string; lastModifiedLedgerSeq: number }>();
  readonly #keysOf = new Map<string, string[]>();

  /** Creates an account, or replaces everything it owns. */
  set(accountId: string, account: FakeAccount): void {
    for (const key of this.#keysOf.get(accountId) ?? []) this.#entries.delete(key);
    const owner = publicKeyOf(accountId);
    const written: string[] = [];
    const put = (key: xdr.LedgerKey, data: string) => {
      const id = key.toXDR('base64');
      this.#entries.set(id, { xdr: data, lastModifiedLedgerSeq: this.ledger });
      written.push(id);
    };
    put(
      xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: owner })),
      accountData(accountId, account).toXDR('base64'),
    );
    for (const line of account.lines ?? [])
      put(
        xdr.LedgerKey.trustline(
          new xdr.LedgerKeyTrustLine({ accountId: owner, asset: trustlineAsset(line.asset) }),
        ),
        trustlineData(accountId, line).toXDR('base64'),
      );
    for (const offer of account.offers ?? [])
      put(
        xdr.LedgerKey.offer(new xdr.LedgerKeyOffer({ sellerId: owner, offerId: BigInt(offer) })),
        'AAAAAg==', // the library only reads the type of an offer
      );
    for (const name of account.data ?? [])
      put(
        xdr.LedgerKey.data(new xdr.LedgerKeyData({ accountId: owner, dataName: name })),
        'AAAAAw==',
      );
    this.#keysOf.set(accountId, written);
  }

  rpc: Rpc = async <Result>(method: string, params: object): Promise<Result> => {
    this.beforeAnswer(this.requests.length);
    this.requests.push({ method, params: params as never });
    if (method === 'getLedgerEntries') return this.#ledgerEntries(params as never) as Result;
    if (method === 'getEvents') return this.#events(params as never) as Result;
    if (method === 'getTransaction') return this.#transaction(params as never) as Result;
    throw new RpcError(-32601, `method not found: ${method}`);
  };

  #ledgerEntries({ keys }: { keys: string[] }) {
    if (keys.length > 200) throw new RpcError(-32602, 'key count exceeds maximum of 200');
    const entries = keys.flatMap((key) => {
      const entry = this.#entries.get(key);
      return entry ? [{ key, ...entry }] : [];
    });
    return { latestLedger: this.ledger, entries };
  }

  #events(params: {
    startLedger?: number;
    endLedger?: number;
    filters: { topics: string[][] }[];
    pagination: { limit: number; cursor?: string };
  }) {
    const { startLedger = 0, endLedger = Number.POSITIVE_INFINITY, filters, pagination } = params;
    if (endLedger - startLedger > this.searchLimit)
      throw new RpcError(-32001, 'request exceeded processing limit threshold');
    const topicsOf = (payment: Payment) => {
      const to = new Address(payment.to).toScVal();
      const asset = nativeToScVal(payment.asset, { type: 'string' });
      return payment.from
        ? [
            nativeToScVal('transfer', { type: 'symbol' }),
            new Address(payment.from).toScVal(),
            to,
            asset,
          ]
        : [nativeToScVal('mint', { type: 'symbol' }), to, asset];
    };
    const matches = (topics: string[]) =>
      filters.some((filter) =>
        filter.topics.some(
          (wanted) =>
            wanted.length === topics.length &&
            wanted.every((topic, i) => topic === '*' || topic === topics[i]),
        ),
      );
    const events = [
      ...this.payments.map((payment) => ({
        ledger: payment.ledger,
        txHash: 'f'.repeat(64),
        topics: topicsOf(payment),
      })),
      ...this.transactions.map(({ ledger, from }, index) => ({
        ledger,
        txHash: hashOf(index),
        topics: [nativeToScVal('fee', { type: 'symbol' }), new Address(from).toScVal()],
      })),
    ]
      .filter(({ ledger }) => ledger >= startLedger && ledger < endLedger)
      .sort((a, b) => a.ledger - b.ledger)
      .map(({ ledger, txHash, topics }, index) => ({
        id: `${String(ledger).padStart(19, '0')}-${String(index).padStart(10, '0')}`,
        txHash,
        topic: topics.map((topic) => topic.toXDR('base64')),
      }))
      .filter((event) => matches(event.topic));
    const from = Number(pagination.cursor ?? 0);
    const page = events.slice(from, from + pagination.limit);
    return { events: page, cursor: String(from + page.length), latestLedger: this.ledger };
  }

  #transaction({ hash }: { hash: string }) {
    const transaction = this.transactions.find((_, index) => hashOf(index) === hash);
    if (!transaction) return { status: 'NOT_FOUND' };
    const changes = transaction.created.map((data) => ({
      created: { last_modified_ledger_seq: transaction.ledger, data, ext: 'v0' },
    }));
    return { status: 'SUCCESS', resultMetaJson: { v4: { operations: [{ changes }] } } };
  }
}
