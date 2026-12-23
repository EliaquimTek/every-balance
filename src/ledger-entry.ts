import { EntryType, readAccount, readTrustlineAsset, type SubentryId } from './subentry.ts';
import { XdrReader } from './xdr.ts';

/** Protocol limit for the signers of one account. */
const MAX_SIGNERS = 20;
const AUTHORIZED_FLAG = 1;

export interface AccountEntry {
  type: 'account';
  balance: bigint;
  /** The ledger's own count of signers, trustlines, offers and data entries. */
  subentryCount: number;
  signerCount: number;
  buyingLiabilities: bigint;
  sellingLiabilities: bigint;
}

export interface TrustlineEntry {
  type: 'trustline';
  asset: SubentryId;
  balance: bigint;
  limit: bigint;
  authorized: boolean;
  buyingLiabilities: bigint;
  sellingLiabilities: bigint;
}

export interface OtherEntry {
  type: 'offer' | 'data';
}

export type LedgerEntry = AccountEntry | TrustlineEntry | OtherEntry;

function readLiabilities(reader: XdrReader) {
  const extended = reader.uint32() === 1;
  return {
    buyingLiabilities: extended ? reader.int64() : 0n,
    sellingLiabilities: extended ? reader.int64() : 0n,
  };
}

function readSigner(reader: XdrReader): void {
  const keyType = reader.uint32();
  reader.bytes(32);
  const signedPayload = 3;
  if (keyType === signedPayload) reader.opaque();
  reader.uint32(); // weight
}

function decodeAccount(reader: XdrReader): AccountEntry {
  readAccount(reader);
  const balance = reader.int64();
  reader.int64(); // sequence number
  const subentryCount = reader.uint32();
  if (reader.uint32() === 1) readAccount(reader); // inflation destination
  reader.uint32(); // flags
  reader.opaque(); // home domain
  reader.bytes(4); // thresholds
  const signerCount = reader.uint32();
  if (signerCount > MAX_SIGNERS) throw new RangeError('Malformed account entry');
  for (let i = 0; i < signerCount; i++) readSigner(reader);
  return { type: 'account', balance, subentryCount, signerCount, ...readLiabilities(reader) };
}

function decodeTrustline(reader: XdrReader): TrustlineEntry {
  readAccount(reader);
  const asset = readTrustlineAsset(reader);
  if (asset === null) throw new TypeError('Malformed trustline entry');
  const balance = reader.int64();
  const limit = reader.int64();
  const authorized = (reader.uint32() & AUTHORIZED_FLAG) !== 0;
  return { type: 'trustline', asset, balance, limit, authorized, ...readLiabilities(reader) };
}

/** Decodes a `LedgerEntryData`, the value that `getLedgerEntries` returns. */
export function decodeLedgerEntry(bytes: Uint8Array): LedgerEntry {
  const reader = new XdrReader(bytes);
  const type = reader.uint32();
  switch (type) {
    case EntryType.account:
      return decodeAccount(reader);
    case EntryType.trustline:
      return decodeTrustline(reader);
    case EntryType.offer:
      return { type: 'offer' };
    case EntryType.data:
      return { type: 'data' };
    default:
      throw new TypeError(`Unexpected ledger entry type ${type}`);
  }
}
