/** The few XDR primitives this library needs. */

export class XdrReader {
  readonly #view: DataView;
  readonly #bytes: Uint8Array;
  #offset = 0;

  constructor(bytes: Uint8Array) {
    this.#bytes = bytes;
    this.#view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  uint32(): number {
    const value = this.#view.getUint32(this.#offset);
    this.#offset += 4;
    return value;
  }

  int64(): bigint {
    const value = this.#view.getBigInt64(this.#offset);
    this.#offset += 8;
    return value;
  }

  bytes(length: number): Uint8Array {
    const end = this.#offset + length;
    if (end > this.#bytes.length) throw new RangeError('Unexpected end of XDR data');
    const value = this.#bytes.slice(this.#offset, end);
    this.#offset = end;
    return value;
  }

  /** Variable-length opaque or string: length, content, zero padding to 4 bytes. */
  opaque(): Uint8Array {
    const length = this.uint32();
    const value = this.bytes(length);
    this.bytes((4 - (length % 4)) % 4);
    return value;
  }
}

export class XdrWriter {
  readonly #chunks: Uint8Array[] = [];

  uint32(value: number): this {
    const chunk = new Uint8Array(4);
    new DataView(chunk.buffer).setUint32(0, value);
    this.#chunks.push(chunk);
    return this;
  }

  int64(value: bigint): this {
    const chunk = new Uint8Array(8);
    new DataView(chunk.buffer).setBigInt64(0, value);
    this.#chunks.push(chunk);
    return this;
  }

  /** Fixed-length opaque, padded with zeros up to `length`. */
  bytes(value: Uint8Array, length = value.length): this {
    if (value.length > length) throw new RangeError('Value does not fit in the XDR field');
    const chunk = new Uint8Array(length);
    chunk.set(value);
    this.#chunks.push(chunk);
    return this;
  }

  opaque(value: Uint8Array): this {
    return this.uint32(value.length).bytes(value, Math.ceil(value.length / 4) * 4);
  }

  finish(): Uint8Array {
    const out = new Uint8Array(this.#chunks.reduce((sum, chunk) => sum + chunk.length, 0));
    let offset = 0;
    for (const chunk of this.#chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
  }
}
