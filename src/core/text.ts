/** UTF-8 byte length of a string, counting each lone surrogate as the 3-byte U+FFFD. */
export function utf8Length(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) {
      bytes += 1;
    } else if (c < 0x800) {
      bytes += 2;
    } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** Length of the valid UTF-8 sequence at `i`, or 0, with the ranges of Go's utf8.DecodeRune. */
function sequenceLength(bytes: Uint8Array, i: number): number {
  const b0 = bytes[i] as number;
  if (b0 < 0x80) {
    return 1;
  }
  const cont = (k: number, lo = 0x80, hi = 0xbf): boolean => {
    const b = bytes[i + k];
    return b !== undefined && b >= lo && b <= hi;
  };
  if (b0 >= 0xc2 && b0 <= 0xdf) {
    return cont(1) ? 2 : 0;
  }
  if (b0 >= 0xe0 && b0 <= 0xef) {
    const lo = b0 === 0xe0 ? 0xa0 : 0x80;
    const hi = b0 === 0xed ? 0x9f : 0xbf;
    return cont(1, lo, hi) && cont(2) ? 3 : 0;
  }
  if (b0 >= 0xf0 && b0 <= 0xf4) {
    const lo = b0 === 0xf0 ? 0x90 : 0x80;
    const hi = b0 === 0xf4 ? 0x8f : 0xbf;
    return cont(1, lo, hi) && cont(2) && cont(3) ? 4 : 0;
  }
  return 0;
}

/**
 * Decodes UTF-8 as Go's encoding/json does: each byte that does not start a valid sequence
 * becomes one U+FFFD. `strict` must be a fatal decoder that keeps a byte order mark.
 */
export function decodeUtf8(
  bytes: Uint8Array,
  strict: { decode(input: Uint8Array): string },
): string {
  try {
    return strict.decode(bytes);
  } catch {
    let out = "";
    let runStart = 0;
    let i = 0;
    while (i < bytes.length) {
      const n = sequenceLength(bytes, i);
      if (n > 0) {
        i += n;
        continue;
      }
      out += `${strict.decode(bytes.subarray(runStart, i))}�`;
      i++;
      runStart = i;
    }
    return out + strict.decode(bytes.subarray(runStart));
  }
}

/** Go unicode.IsSpace: JavaScript's trim() also strips U+FEFF and keeps U+0085. */
const GO_SPACE = "[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]";
const GO_TRIM = new RegExp(`^${GO_SPACE}+|${GO_SPACE}+$`, "g");

/** Go strings.TrimSpace. */
export function goTrimSpace(value: string): string {
  return value.replace(GO_TRIM, "");
}
