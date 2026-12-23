/** Encoding of Stellar account IDs (`G...`), as defined by SEP-23. */

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const ACCOUNT_VERSION_BYTE = 6 << 3;

function crc16(bytes: Uint8Array): number {
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++)
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

/** Returns the 32-byte public key of an account ID. Throws when the ID is not valid. */
export function decodeAccountId(accountId: string): Uint8Array {
  if (!/^G[A-Z2-7]{55}$/.test(accountId)) throw new TypeError(`Invalid account ID: ${accountId}`);
  const raw = new Uint8Array(35);
  let buffer = 0;
  let bits = 0;
  let length = 0;
  for (const char of accountId) {
    buffer = ((buffer << 5) | ALPHABET.indexOf(char)) & 0xfff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      raw[length++] = (buffer >> bits) & 0xff;
    }
  }
  const checksum = crc16(raw.subarray(0, 33));
  const valid =
    raw[0] === ACCOUNT_VERSION_BYTE && raw[33] === (checksum & 0xff) && raw[34] === checksum >> 8;
  if (!valid) throw new TypeError(`Invalid account ID: ${accountId}`);
  return raw.slice(1, 33);
}

/** Returns the account ID of a 32-byte public key. */
export function encodeAccountId(publicKey: Uint8Array): string {
  if (publicKey.length !== 32) throw new TypeError('A public key has 32 bytes');
  const raw = new Uint8Array(35);
  raw[0] = ACCOUNT_VERSION_BYTE;
  raw.set(publicKey, 1);
  const checksum = crc16(raw.subarray(0, 33));
  raw[33] = checksum & 0xff;
  raw[34] = checksum >> 8;
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const byte of raw) {
    buffer = ((buffer << 8) | byte) & 0xfff;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET[(buffer >> bits) & 31];
    }
  }
  return out;
}
