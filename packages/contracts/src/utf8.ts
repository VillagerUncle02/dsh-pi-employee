const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function utf8ByteLength(value: string): number {
  return textEncoder.encode(value).length;
}

export function decodeUtf8(bytes: Uint8Array): string {
  return textDecoder.decode(bytes);
}

export interface TruncatedUtf8 {
  readonly text: string;
  readonly truncated: boolean;
  readonly bytes: number;
}

/**
 * Truncate to at most maxBytes of raw UTF-8 without splitting a Unicode scalar.
 */
export function truncateUtf8Scalar(value: string, maxBytes: number): TruncatedUtf8 {
  const fullBytes = utf8ByteLength(value);
  if (fullBytes <= maxBytes) {
    return { text: value, truncated: false, bytes: fullBytes };
  }
  if (maxBytes <= 0) {
    return { text: "", truncated: value.length > 0, bytes: 0 };
  }
  let output = "";
  let bytes = 0;
  for (const scalar of value) {
    const scalarBytes = utf8ByteLength(scalar);
    if (bytes + scalarBytes > maxBytes) break;
    output += scalar;
    bytes += scalarBytes;
  }
  return { text: output, truncated: true, bytes };
}
