import { bytesToLatin1, fromHex, latin1ToBytes, toHex } from './bytes.ts';
import { decodeAccountId, encodeAccountId } from './strkey.ts';
import { type XdrReader, XdrWriter } from './xdr.ts';

/**
 * Something an account owns on the ledger, written as one string:
 *
 * - `USDC:GA5Z...`  trustline to an issued asset
 * - `pool#<hex>`    trustline to the shares of a liquidity pool
 * - `offer#<id>`    open offer
 * - `data#<name>`   data entry
 *
 * Asset codes are alphanumeric, so `#` never makes two kinds look alike.
 */
export type SubentryId = string;

/** `LedgerEntryType` values from the Stellar protocol. */
export const EntryType = { account: 0, trustline: 1, offer: 2, data: 3 } as const;

/** `AssetType` values from the Stellar protocol. */
export const AssetType = { native: 0, alphanum4: 1, alphanum12: 2, poolShare: 3 } as const;

const ED25519_KEY_TYPE = 0;

function writeAccount(writer: XdrWriter, publicKey: Uint8Array): XdrWriter {
  return writer.uint32(ED25519_KEY_TYPE).bytes(publicKey);
}

export function readAccount(reader: XdrReader): Uint8Array {
  if (reader.uint32() !== ED25519_KEY_TYPE) throw new TypeError('Unknown public key type');
  return reader.bytes(32);
}

/** Reads a `TrustLineAsset`. Returns `null` for the native asset, which has no trustline. */
export function readTrustlineAsset(reader: XdrReader): SubentryId | null {
  const type = reader.uint32();
  if (type === AssetType.native) return null;
  if (type === AssetType.poolShare) return `pool#${toHex(reader.bytes(32))}`;
  if (type !== AssetType.alphanum4 && type !== AssetType.alphanum12)
    throw new TypeError(`Unknown asset type ${type}`);
  const code = bytesToLatin1(reader.bytes(type === AssetType.alphanum4 ? 4 : 12));
  return `${code.replace(/\0+$/, '')}:${encodeAccountId(readAccount(reader))}`;
}

/** XDR of the `LedgerKey` of an account. */
export function accountLedgerKey(publicKey: Uint8Array): Uint8Array {
  return writeAccount(new XdrWriter().uint32(EntryType.account), publicKey).finish();
}

/**
 * XDR of the `LedgerKey` of a subentry. The account always comes from the caller, never
 * from the directory, so a directory cannot point at somebody else's entries.
 */
export function subentryLedgerKey(publicKey: Uint8Array, id: SubentryId): Uint8Array {
  const writer = new XdrWriter();
  const separator = id.search(/[:#]/);
  const head = id.slice(0, separator);
  const tail = id.slice(separator + 1);

  if (id[separator] === ':') {
    if (!/^[a-zA-Z0-9]{1,12}$/.test(head)) throw new TypeError(`Invalid asset code: ${head}`);
    const short = head.length <= 4;
    writeAccount(writer.uint32(EntryType.trustline), publicKey)
      .uint32(short ? AssetType.alphanum4 : AssetType.alphanum12)
      .bytes(latin1ToBytes(head), short ? 4 : 12);
    return writeAccount(writer, decodeAccountId(tail)).finish();
  }
  if (head === 'pool' && /^[0-9a-f]{64}$/.test(tail)) {
    return writeAccount(writer.uint32(EntryType.trustline), publicKey)
      .uint32(AssetType.poolShare)
      .bytes(fromHex(tail))
      .finish();
  }
  if (head === 'offer' && /^\d{1,19}$/.test(tail)) {
    return writeAccount(writer.uint32(EntryType.offer), publicKey).int64(BigInt(tail)).finish();
  }
  if (head === 'data' && tail.length >= 1 && tail.length <= 64) {
    return writeAccount(writer.uint32(EntryType.data), publicKey)
      .opaque(latin1ToBytes(tail))
      .finish();
  }
  throw new TypeError(`Invalid subentry: ${id}`);
}
