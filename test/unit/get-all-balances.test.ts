import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { beforeEach, describe, it } from 'node:test';
import { xdr } from '@stellar/stellar-sdk';
import type { Directory } from '../../src/directory.ts';
import { type AccountBalances, formatUnits, getAllBalances } from '../../src/index.ts';
import { created, FakeLedger, randomAccountId } from '../helpers/fake-ledger.ts';

const alice = randomAccountId();
const usdc = `USDC:${randomAccountId()}`;
const peso = `MIPUEBLO:${randomAccountId()}`;
const pool = randomBytes(32).toString('hex');

/** A directory that gives a fixed answer. */
const says =
  (subentries: string[], ledger = 900): Directory =>
  async () => ({ ledger, subentries });

let ledger: FakeLedger;
beforeEach(() => {
  ledger = new FakeLedger();
});

async function balancesOf(
  directory: Directory,
  options: { knownAssets?: string[]; catchUp?: boolean } = {},
): Promise<AccountBalances> {
  const result = await getAllBalances(alice, { rpc: ledger.rpc, directory, ...options });
  assert.ok(result.exists);
  return result;
}

const names = (result: AccountBalances) =>
  result.balances
    .map((balance) => (balance.type === 'asset' ? balance.asset : `pool#${balance.poolId}`))
    .sort();

describe('getAllBalances', () => {
  it('returns every balance with its exact value', async () => {
    ledger.set(alice, {
      balance: 25_000_001n,
      liabilities: [1n, 2n],
      lines: [
        { asset: usdc, balance: 1n, liabilities: [3n, 4n] },
        { asset: peso, balance: 9_223_372_036_854_775_807n, authorized: false },
        { asset: pool, balance: 0n },
      ],
    });
    const result = await balancesOf(says([usdc, peso, `pool#${pool}`]));

    assert.equal(result.complete, true);
    assert.equal(result.missing, 0);
    assert.deepEqual(result.entries, {
      expected: 4,
      found: 4, // the pool counts twice
      signers: 0,
      trustlines: 2,
      poolShares: 1,
      offers: 0,
      data: 0,
    });
    assert.equal(result.ledger, 1_000);
    assert.equal(result.directoryLedger, 900);
    assert.deepEqual(result.warnings, []);
    assert.deepEqual(result.native, {
      amount: '2.5000001',
      units: 25_000_001n,
      buyingLiabilities: 1n,
      sellingLiabilities: 2n,
    });
    const [first, second, third] = result.balances;
    assert.deepEqual(first, {
      type: 'asset',
      asset: usdc,
      code: 'USDC',
      issuer: usdc.slice(5),
      amount: '0.0000001',
      units: 1n,
      limit: 9_223_372_036_854_775_807n,
      authorized: true,
      buyingLiabilities: 3n,
      sellingLiabilities: 4n,
    });
    assert.equal(second?.amount, '922337203685.4775807');
    assert.equal(second?.authorized, false);
    assert.ok(third?.type === 'poolShares' && third.poolId === pool);
  });

  it('counts signers of every kind, offers and data entries', async () => {
    const raw = () => randomBytes(32);
    ledger.set(alice, {
      homeDomain: 'example.org',
      inflationDestination: randomAccountId(),
      signers: [
        xdr.SignerKey.signerKeyTypeEd25519(raw()),
        xdr.SignerKey.signerKeyTypePreAuthTx(raw()),
        xdr.SignerKey.signerKeyTypeHashX(raw()),
        xdr.SignerKey.signerKeyTypeEd25519SignedPayload(
          new xdr.SignerKeyEd25519SignedPayload({ ed25519: raw(), payload: randomBytes(29) }),
        ),
      ],
      liabilities: [5n, 6n],
      lines: [{ asset: usdc }],
      offers: [7, 8],
      data: ['config.memo_required'],
    });
    const result = await balancesOf(
      says([usdc, 'offer#7', 'offer#8', 'data#config.memo_required']),
    );
    assert.equal(result.complete, true);
    assert.deepEqual(result.entries, {
      expected: 8,
      found: 8,
      signers: 4,
      trustlines: 1,
      poolShares: 0,
      offers: 2,
      data: 1,
    });
    assert.equal(result.native.sellingLiabilities, 6n); // read after the last signer
  });

  it('is complete for an account that only holds lumens', async () => {
    ledger.set(alice, {});
    const result = await balancesOf(says([]));
    assert.equal(result.complete, true);
    assert.deepEqual(result.balances, []);
  });

  it('reports accounts that do not exist', async () => {
    const result = await getAllBalances(alice, { rpc: ledger.rpc, directory: says([usdc]) });
    assert.deepEqual(result, { exists: false, accountId: alice, ledger: 1_000 });
  });

  it('rejects anything that is not an account ID before asking the network', async () => {
    await assert.rejects(getAllBalances('alice', { rpc: ledger.rpc }), TypeError);
    assert.equal(ledger.requests.length, 0);
  });

  it('works without a directory when the app already knows every asset', async () => {
    ledger.set(alice, { lines: [{ asset: usdc }] });
    const options = { rpc: ledger.rpc, knownAssets: ['native', usdc, peso] };
    const result = await getAllBalances(alice, options);
    assert.ok(result.exists && result.complete);
    assert.equal(result.directoryLedger, null);
  });

  it('keeps working, and says so, when the directory is down', async () => {
    ledger.set(alice, { lines: [{ asset: usdc }, { asset: peso }] });
    const down: Directory = async () => {
      throw new Error('connection refused');
    };
    const result = await balancesOf(down, { knownAssets: [usdc] });
    assert.equal(result.complete, false);
    assert.equal(result.missing, 1);
    assert.deepEqual(names(result), [usdc]);
    assert.deepEqual(result.warnings, ['Directory unavailable: connection refused']);
  });

  it('lets RPC failures through', async () => {
    const rpc = async () => {
      throw new Error('Stellar RPC answered HTTP 503');
    };
    await assert.rejects(getAllBalances(alice, { rpc, directory: says([]) }), /503/);
  });
});

describe('a directory that lies', () => {
  const held = [usdc, peso, `pool#${pool}`];
  const fakes = Array.from({ length: 50 }, (_, i) => `F${i}:${randomAccountId()}`);
  beforeEach(() => {
    ledger.set(alice, { lines: [{ asset: usdc }, { asset: peso }, { asset: pool }] });
  });

  const caught: [string, string[], number][] = [
    ['hides an asset', [usdc, `pool#${pool}`], 1],
    ['hides a pool', [usdc, peso], 2],
    ['hides everything', [], 4],
    ['replaces an asset with a made-up one', [usdc, `pool#${pool}`, fakes[0] ?? ''], 1],
    ['repeats an asset to make the count fit', [usdc, usdc, usdc, `pool#${pool}`], 1],
    ['fills the gap with garbage', [usdc, `pool#${pool}`, '', 'pool#', '\u{1f4b8}:x'], 1],
    ['answers with offers that do not exist', [usdc, `pool#${pool}`, 'offer#1', 'offer#2'], 1],
  ];
  for (const [name, answer, missing] of caught)
    it(`is caught when it ${name}`, async () => {
      const result = await balancesOf(says(answer));
      assert.equal(result.complete, false);
      assert.equal(result.missing, missing);
    });

  it('changes nothing when it adds assets that the account does not hold', async () => {
    const result = await balancesOf(says([...fakes, ...held]));
    assert.equal(result.complete, true);
    assert.deepEqual(names(result), [...held].sort());
  });

  it('cannot make the client ask for an unlimited number of entries', async () => {
    const flood = Array.from({ length: 50_000 }, (_, i) => `offer#${i + 1}`);
    const result = await balancesOf(says(flood), { catchUp: false });
    assert.equal(result.complete, false);
    assert.ok(ledger.requests.length <= 25, `${ledger.requests.length} requests`);
  });

  it('cannot hide one entry of a random account, whichever it is', async () => {
    const lines = Array.from({ length: 30 }, (_, i) => `R${i}:${randomAccountId()}`);
    ledger.set(alice, { lines: lines.map((asset) => ({ asset })) });
    for (const hidden of lines) {
      const result = await balancesOf(says(lines.filter((asset) => asset !== hidden)));
      assert.equal(result.missing, 1, hidden);
      assert.equal(result.complete, false, hidden);
    }
  });
});

describe('accounts larger than one RPC request', () => {
  const lines = Array.from({ length: 450 }, (_, i) => `L${i}:${randomAccountId()}`);
  const holding = { lines: lines.map((asset) => ({ asset })) };

  it('are read completely', async () => {
    ledger.set(alice, holding);
    const result = await balancesOf(says(lines));
    assert.equal(result.complete, true);
    assert.equal(result.balances.length, 450);
    assert.equal(ledger.requests.length, 3);
    for (const { params } of ledger.requests) assert.ok((params.keys?.length ?? 0) <= 200);
  });

  it('are proven at the oldest ledger when nothing changed between answers', async () => {
    ledger.set(alice, holding);
    ledger.beforeAnswer = () => {
      ledger.ledger++;
    };
    const result = await balancesOf(says(lines));
    assert.equal(result.complete, true);
    assert.equal(result.ledger, 1_001);
    assert.equal(ledger.requests.length, 3);
  });

  it('are read again when they change halfway', async () => {
    ledger.set(alice, holding);
    ledger.beforeAnswer = (request) => {
      if (request !== 1) return;
      ledger.ledger++;
      ledger.set(alice, { lines: [...holding.lines.slice(1), { asset: usdc }] });
    };
    const result = await balancesOf(says([...lines, usdc]));
    assert.equal(ledger.requests.length, 6);
    assert.equal(result.complete, true);
    assert.equal(result.balances.length, 450);
  });

  it('are never called complete while they keep changing', async () => {
    ledger.set(alice, holding);
    ledger.beforeAnswer = () => {
      ledger.ledger++;
      ledger.set(alice, holding);
    };
    const result = await balancesOf(says(lines));
    assert.equal(result.entries.found, result.entries.expected);
    assert.equal(result.complete, false);
    assert.match(result.warnings.join(), /kept changing/);
  });
});

describe('entries newer than the directory', () => {
  beforeEach(() => {
    ledger.ledger = 20_000;
    ledger.set(alice, { lines: [{ asset: usdc }, { asset: peso }] });
  });

  for (const [kind, from] of [
    ['another account', randomAccountId()],
    ['the issuer', undefined],
  ] as const)
    it(`are found through a payment from ${kind}`, async () => {
      ledger.payments = [{ ledger: 15_000, to: alice, asset: peso, ...(from ? { from } : {}) }];
      const result = await balancesOf(says([usdc], 1_000));
      assert.equal(result.complete, true);
      assert.deepEqual(names(result), [peso, usdc].sort());
    });

  it('stay missing when nothing names them', async () => {
    ledger.payments = [{ ledger: 15_000, to: randomAccountId(), asset: peso }];
    const result = await balancesOf(says([usdc], 1_000));
    assert.equal(result.complete, false);
    assert.equal(result.missing, 1);
  });

  it('are found in smaller searches when the server refuses large ones', async () => {
    ledger.searchLimit = 1_000;
    ledger.payments = [{ ledger: 1_001, to: alice, asset: peso }];
    const result = await balancesOf(says([usdc], 1_000));
    assert.equal(result.complete, true);
  });

  it('are found behind more than one page of payments', async () => {
    const noise = Array.from({ length: 2_500 }, () => ({ ledger: 5_000, to: alice, asset: usdc }));
    ledger.payments = [...noise, { ledger: 5_001, to: alice, asset: peso }];
    const result = await balancesOf(says([usdc], 1_000));
    assert.equal(result.complete, true);
  });

  it('leave a warning when the search fails', async () => {
    ledger.searchLimit = 1;
    const result = await balancesOf(says([usdc], 1_000));
    assert.equal(result.complete, false);
    assert.match(result.warnings.join(), /Recent activity incomplete/);
  });

  it('are found in the transactions of the account, whatever their kind', async () => {
    const holding = { lines: [{ asset: usdc }, { asset: peso }, { asset: pool }] };
    ledger.set(alice, { ...holding, offers: [77], data: ['note'] });
    ledger.transactions = [
      { ledger: 5_000, from: alice, created: [created.asset(alice, peso)] },
      { ledger: 6_000, from: alice, created: [created.pool(alice, pool)] },
      {
        ledger: 7_000,
        from: alice,
        created: [created.offer(alice, 77), created.data(alice, 'note')],
      },
      { ledger: 8_000, from: alice, created: [created.offer(randomAccountId(), 78)] },
    ];
    const result = await balancesOf(says([usdc], 1_000));
    assert.equal(result.complete, true);
    assert.deepEqual(result.entries, {
      expected: 6,
      found: 6,
      signers: 0,
      trustlines: 2,
      poolShares: 1,
      offers: 1,
      data: 1,
    });
  });

  it('are searched newest first, and only until nothing is missing', async () => {
    ledger.transactions = Array.from({ length: 80 }, (_, i) => ({
      ledger: 5_000 + i,
      from: alice,
      created: i === 75 ? [created.asset(alice, peso)] : [],
    }));
    const result = await balancesOf(says([usdc], 1_000));
    assert.equal(result.complete, true);
    const read = ledger.requests.filter(({ method }) => method === 'getTransaction');
    assert.equal(read.length, 10);
  });

  it('are not searched forever in an account that never stops', async () => {
    ledger.transactions = Array.from({ length: 500 }, (_, i) => ({
      ledger: 5_000 + i,
      from: alice,
      created: [],
    }));
    const result = await balancesOf(says([usdc], 1_000));
    assert.equal(result.complete, false);
    assert.match(result.warnings.join(), /too many transactions/);
    const read = ledger.requests.filter(({ method }) => method === 'getTransaction');
    assert.equal(read.length, 100);
  });

  it('are not searched when nothing is missing, or when the caller says no', async () => {
    await balancesOf(says([usdc, peso]));
    await balancesOf(says([usdc]), { catchUp: false });
    assert.ok(ledger.requests.every(({ method }) => method === 'getLedgerEntries'));
  });
});

describe('formatUnits', () => {
  it('always shows seven decimals', () => {
    assert.equal(formatUnits(0n), '0.0000000');
    assert.equal(formatUnits(1n), '0.0000001');
    assert.equal(formatUnits(10_000_000n), '1.0000000');
    assert.equal(formatUnits(9_223_372_036_854_775_807n), '922337203685.4775807');
  });
});
