/** Every hand-written encoder is checked against the official Stellar SDK. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';
import { Asset, StrKey, xdr } from '@stellar/stellar-sdk';
import { fromBase64, fromHex, toBase64, toHex } from '../../src/bytes.ts';
import { decodeAccountId, encodeAccountId } from '../../src/strkey.ts';
import { accountLedgerKey, subentryLedgerKey } from '../../src/subentry.ts';

const key = () => new Uint8Array(randomBytes(32));
const sdkAccount = (publicKey: Uint8Array) =>
  xdr.PublicKey.publicKeyTypeEd25519(Buffer.from(publicKey));
const same = (actual: Uint8Array, expected: Uint8Array) =>
  assert.equal(toHex(actual), toHex(new Uint8Array(expected)));

describe('account IDs', () => {
  it('match the SDK in both directions', () => {
    for (let i = 0; i < 500; i++) {
      const publicKey = key();
      const id = StrKey.encodeEd25519PublicKey(Buffer.from(publicKey));
      assert.equal(encodeAccountId(publicKey), id);
      same(decodeAccountId(id), publicKey);
    }
  });

  it('reject every single-character typo', () => {
    const id = encodeAccountId(key());
    for (let i = 1; i < id.length; i++) {
      const typo = id.slice(0, i) + (id[i] === 'A' ? 'B' : 'A') + id.slice(i + 1);
      assert.throws(() => decodeAccountId(typo), TypeError);
    }
  });

  it('reject other kinds of address and empty text', () => {
    const contract = StrKey.encodeContract(Buffer.from(key()));
    const secret = StrKey.encodeEd25519SecretSeed(Buffer.from(key()));
    for (const text of ['', 'G', contract, secret, `${encodeAccountId(key())}A`])
      assert.throws(() => decodeAccountId(text), TypeError);
  });
});

describe('ledger keys', () => {
  it('match the SDK for an account', () => {
    const publicKey = key();
    const expected = xdr.LedgerKey.account(
      new xdr.LedgerKeyAccount({ accountId: sdkAccount(publicKey) }),
    );
    same(accountLedgerKey(publicKey), expected.toXDR());
  });

  it('match the SDK for assets with codes of 1 to 12 characters', () => {
    const publicKey = key();
    for (let length = 1; length <= 12; length++) {
      const asset = new Asset('aB3dE5gH7jK9'.slice(0, length), encodeAccountId(key()));
      const expected = xdr.LedgerKey.trustline(
        new xdr.LedgerKeyTrustLine({
          accountId: sdkAccount(publicKey),
          asset: asset.toTrustLineXDRObject(),
        }),
      );
      same(subentryLedgerKey(publicKey, `${asset.code}:${asset.issuer}`), expected.toXDR());
    }
  });

  it('match the SDK for pool shares, offers and data entries', () => {
    const publicKey = key();
    const accountId = sdkAccount(publicKey);
    const pool = randomBytes(32);
    same(
      subentryLedgerKey(publicKey, `pool#${pool.toString('hex')}`),
      xdr.LedgerKey.trustline(
        new xdr.LedgerKeyTrustLine({
          accountId,
          asset: xdr.TrustLineAsset.assetTypePoolShare(new xdr.PoolId(pool)),
        }),
      ).toXDR(),
    );
    same(
      subentryLedgerKey(publicKey, 'offer#9007199254740993'),
      xdr.LedgerKey.offer(
        new xdr.LedgerKeyOffer({
          sellerId: accountId,
          offerId: xdr.Int64.fromString('9007199254740993'),
        }),
      ).toXDR(),
    );
    for (const name of ['a', 'ab', 'abc', 'abcd', 'config.memo_required', 'x'.repeat(64)])
      same(
        subentryLedgerKey(publicKey, `data#${name}`),
        xdr.LedgerKey.data(new xdr.LedgerKeyData({ accountId, dataName: name })).toXDR(),
      );
  });

  it('do not confuse asset codes with the other kinds of subentry', () => {
    const issuer = encodeAccountId(key());
    const seen = ['pool', 'offer', 'data'].flatMap((word) => [
      toHex(subentryLedgerKey(key(), `${word}:${issuer}`).subarray(0, 4)),
    ]);
    assert.deepEqual(new Set(seen), new Set(['00000001'])); // all of them are trustlines
  });

  it('reject malformed subentries', () => {
    const issuer = encodeAccountId(key());
    const bad = ['', 'USDC', ':', `:${issuer}`, `TOOLONGASSETCODE:${issuer}`, `US-D:${issuer}`];
    bad.push('USDC:nobody', 'pool#abc', 'offer#-1', 'offer#x', 'data#', `data#${'x'.repeat(65)}`);
    bad.push('claim#1');
    for (const id of bad) assert.throws(() => subentryLedgerKey(key(), id), TypeError, id);
  });
});

describe('byte helpers', () => {
  it('round-trip hex and base64', () => {
    for (let length = 0; length < 40; length++) {
      const bytes = new Uint8Array(randomBytes(length));
      same(fromHex(toHex(bytes)), bytes);
      assert.equal(toBase64(bytes), Buffer.from(bytes).toString('base64'));
      same(fromBase64(toBase64(bytes)), bytes);
    }
    assert.throws(() => fromHex('abc'), TypeError);
    assert.throws(() => fromHex('zz'), TypeError);
  });
});
