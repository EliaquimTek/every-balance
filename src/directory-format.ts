/**
 * Binary format of the static directory. The builder writes it and the client reads it.
 *
 * Accounts are split into 4096 shards by the first 12 bits of their public key. Inside a
 * shard an account is identified by its next 20 bits. Two accounts may share those bits:
 * their entries are merged, which only adds candidates that the ledger then reports as
 * nonexistent. That keeps the files small without making any answer wrong.
 *
 * Shard: account*, sorted by ID, every integer as a LEB128 varint:
 *   ID delta · asset count · asset index deltas · offer count · offer ID deltas
 *   · data entry count · (length, bytes)*
 *
 * Asset indexes point into tables of ASSETS_PER_TABLE names, most used assets first.
 */
import { bytesToLatin1, latin1ToBytes } from './bytes.ts';

export const FORMAT_VERSION = 1;
export const ASSETS_PER_TABLE = 512;

export interface AccountRecord {
  /** Bits 12 to 31 of the public key. */
  id: number;
  /** Indexes into the asset tables, ascending. */
  assets: number[];
  /** Offer IDs, ascending. */
  offers: number[];
  dataNames: string[];
}

/** Name of the shard that holds an account: the first three hex digits of its key. */
export function shardName(publicKey: Uint8Array): string {
  return (((publicKey[0] ?? 0) << 4) | ((publicKey[1] ?? 0) >> 4)).toString(16).padStart(3, '0');
}

/** ID of an account inside its shard. */
export function recordId(publicKey: Uint8Array): number {
  return (((publicKey[1] ?? 0) & 15) << 16) | ((publicKey[2] ?? 0) << 8) | (publicKey[3] ?? 0);
}

class VarintWriter {
  readonly bytes: number[] = [];

  write(value: number): void {
    let rest = value;
    while (rest > 127) {
      this.bytes.push((rest % 128) | 128);
      rest = Math.floor(rest / 128); // no bit shifts: offer IDs may not fit in 32 bits
    }
    this.bytes.push(rest);
  }

  writeSorted(values: number[]): void {
    this.write(values.length);
    let previous = 0;
    for (const value of values) {
      this.write(value - previous);
      previous = value;
    }
  }
}

class VarintReader {
  #offset = 0;
  readonly #bytes: Uint8Array;

  constructor(bytes: Uint8Array) {
    this.#bytes = bytes;
  }

  get done(): boolean {
    return this.#offset >= this.#bytes.length;
  }

  read(): number {
    let value = 0;
    let scale = 1;
    for (;;) {
      const byte = this.#bytes[this.#offset++];
      if (byte === undefined) throw new RangeError('Truncated directory shard');
      value += (byte & 127) * scale;
      if (byte < 128) return value;
      scale *= 128;
    }
  }

  readSorted(): number[] {
    const values: number[] = [];
    let previous = 0;
    for (let left = this.read(); left > 0; left--) {
      previous += this.read();
      values.push(previous);
    }
    return values;
  }

  readString(): string {
    const length = this.read();
    const start = this.#offset;
    this.#offset += length;
    if (this.#offset > this.#bytes.length) throw new RangeError('Truncated directory shard');
    return bytesToLatin1(this.#bytes.subarray(start, this.#offset));
  }
}

/** Encodes the records of one shard. They must be sorted by ID, without repeated IDs. */
export function encodeShard(records: AccountRecord[]): Uint8Array {
  const writer = new VarintWriter();
  let previous = 0;
  for (const record of records) {
    writer.write(record.id - previous);
    previous = record.id;
    writer.writeSorted(record.assets);
    writer.writeSorted(record.offers);
    writer.write(record.dataNames.length);
    for (const name of record.dataNames) {
      const bytes = latin1ToBytes(name);
      writer.write(bytes.length);
      writer.bytes.push(...bytes);
    }
  }
  return Uint8Array.from(writer.bytes);
}

/** Decodes a shard, one record at a time. */
export function* decodeShard(bytes: Uint8Array): Generator<AccountRecord> {
  const reader = new VarintReader(bytes);
  let id = 0;
  while (!reader.done) {
    id += reader.read();
    const assets = reader.readSorted();
    const offers = reader.readSorted();
    const dataNames: string[] = [];
    for (let left = reader.read(); left > 0; left--) dataNames.push(reader.readString());
    yield { id, assets, offers, dataNames };
  }
}
