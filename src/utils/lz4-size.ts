/** Validate the pinned lz4js-supported frame subset and count output before allocation.
 * Checksums are not authenticity: use GCM for hostile storage. Dictionary and
 * block-checksum frames are rejected because lz4js 0.2 does not decode them safely.
 */
export function lz4DecodedSize(source: Buffer, maximum: number): number {
  const malformed = () => new Error('tricache: malformed or unsupported LZ4 frame');
  const oversized = () => new Error(`tricache: decompressed payload exceeds maximum safety threshold of ${maximum} bytes`);
  if (source.length < 11 || source.readUInt32LE(0) !== 0x184d2204) throw malformed();
  const flags = source[4];
  const descriptor = source[5];
  const blockMaximum = [0, 0, 0, 0, 65536, 262144, 1048576, 4194304][descriptor >> 4];
  if ((flags & 0xc0) !== 0x40 || (flags & 0x13) !== 0 || (descriptor & 0x8f) !== 0 || !blockMaximum) throw malformed();
  let cursor = 6;
  let declared: number | undefined;
  if (flags & 8) {
    if (cursor + 9 > source.length) throw malformed();
    const size = source.readBigUInt64LE(cursor);
    if (size > BigInt(maximum)) throw oversized();
    declared = Number(size);
    cursor += 8;
  }
  cursor++; // Header checksum is consumed by the codec; not an authentication claim.
  let total = 0;
  const grow = (amount: number) => {
    if (amount > maximum - total) throw oversized();
    total += amount;
  };
  while (true) {
    if (cursor + 4 > source.length) throw malformed();
    const rawLength = source.readUInt32LE(cursor);
    cursor += 4;
    if (rawLength === 0) break;
    const length = rawLength & 0x7fffffff;
    if (length > blockMaximum || length > source.length - cursor) throw malformed();
    const end = cursor + length;
    const blockStart = total;
    if (rawLength & 0x80000000) {
      grow(length);
      cursor = end;
    } else {
      const readLength = (initial: number) => {
        let count = initial;
        if (initial === 15) {
          let extra: number;
          do {
            if (cursor >= end) throw malformed();
            extra = source[cursor++];
            count += extra;
            if (count > maximum) throw oversized();
          } while (extra === 255);
        }
        return count;
      };
      while (cursor < end) {
        const token = source[cursor++];
        const literals = readLength(token >>> 4);
        if (literals > end - cursor) throw malformed();
        grow(literals);
        cursor += literals;
        if (cursor === end) break;
        if (cursor + 2 > end) throw malformed();
        const offset = source.readUInt16LE(cursor);
        cursor += 2;
        const history = flags & 0x20 ? total - blockStart : total;
        if (offset === 0 || offset > history) throw malformed();
        grow(readLength(token & 15) + 4);
      }
    }
    if (total - blockStart > blockMaximum) throw malformed();
  }
  if (flags & 4) cursor += 4; // Content checksum is not verified by the pinned codec.
  if (cursor !== source.length || declared !== undefined && declared !== total) throw malformed();
  return total;
}
