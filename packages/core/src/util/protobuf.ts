/**
 * Just enough protobuf to read a few known fields of a message without its schema: field
 * numbers and raw values. Cursor and Grok Build keep an agent's state in this form.
 */
export interface ProtoField {
  no: number;
  /** A varint or fixed-size number (enums, counts, times); exact up to 2^53. */
  num?: number;
  /** A string, bytes or an embedded message. */
  bytes?: Uint8Array;
}

/** The message's fields in order, or undefined when the bytes are not a protobuf message. */
export function protoFields(buf: Uint8Array): ProtoField[] | undefined {
  const out: ProtoField[] = [];
  let i = 0;
  const varint = (): number | undefined => {
    let v = 0;
    let scale = 1;
    for (let n = 0; n < 10; n += 1) {
      if (i >= buf.length) return undefined;
      const b = buf[i++]!;
      v += (b & 0x7f) * scale;
      if (b < 0x80) return v;
      scale *= 128;
    }
    return undefined;
  };
  while (i < buf.length) {
    const tag = varint();
    if (tag === undefined) return undefined;
    const no = Math.floor(tag / 8);
    if (no < 1 || no > 536_870_911) return undefined;
    switch (tag % 8) {
      case 0: {
        const num = varint();
        if (num === undefined) return undefined;
        out.push({ no, num });
        break;
      }
      case 1:
      case 5: {
        const size = tag % 8 === 1 ? 8 : 4;
        if (i + size > buf.length) return undefined;
        let num = 0;
        for (let k = size - 1; k >= 0; k -= 1) num = num * 256 + buf[i + k]!;
        i += size;
        out.push({ no, num });
        break;
      }
      case 2: {
        const len = varint();
        if (len === undefined || i + len > buf.length) return undefined;
        out.push({ no, bytes: buf.subarray(i, i + len) });
        i += len;
        break;
      }
      default:
        return undefined;
    }
  }
  return out;
}

export const protoText = (b: Uint8Array | undefined): string | undefined => (b ? Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('utf8') : undefined);
export const protoHex = (b: Uint8Array): string => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('hex');
