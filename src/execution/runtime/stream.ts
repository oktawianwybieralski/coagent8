/**
 * Byte, stream, and decoding runtime primitives.
 *
 * @packageDocumentation
 */

import { constants as bufferConstants } from 'node:buffer';
import { StringDecoder } from 'node:string_decoder';
import { BufferLimitError } from '../../contracts/error.js';

export { BufferLimitError };

/**
 * Node.js maximum JavaScript string length (`buffer.constants.MAX_STRING_LENGTH`).
 * Enforced even when a caller turns off the per-line UTF-8 byte bound so joining chunks
 * never throws an uncaught `RangeError`.
 */
export const MAX_LINE_STRING_LENGTH = bufferConstants.MAX_STRING_LENGTH;

/** Maximum bytes decoded in one `StringDecoder.write` call so oversized Buffers never exceed V8 string limits. */
const MAX_DECODE_SLICE_BYTES = 4 * 1024 * 1024;

/** Options for {@link createLineDecoder}. */
export interface LineDecoderOptions {
  /**
   * Maximum JavaScript string length (UTF-16 code units) before joining chunks into one line.
   * Defaults to {@link MAX_LINE_STRING_LENGTH}; injectable so tests can exercise the ceiling
   * without allocating ~512 MiB.
   */
  maxStringLength?: number;
  /**
   * Optional remediation hint appended to `BufferLimitError` when a configured `maxBytes`
   * bound is exceeded. Omitted for non-turn reads and for the Node.js string-length ceiling.
   */
  limitHint?: string;
}

/**
 * Truncates a UTF-8 string to a maximum byte length without splitting multi-byte characters.
 * Guarantees that the resulting string's UTF-8 byte length NEVER exceeds maxBytes.
 */
export function truncateToByteLength(str: string, maxBytes: number, suffix = '...[truncated]'): string {
  if (typeof str !== 'string' || maxBytes <= 0) return '';
  if (str.length <= maxBytes && Buffer.byteLength(str, 'utf8') <= maxBytes) return str;

  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  if (suffixBytes >= maxBytes) {
    const sBuf = Buffer.allocUnsafe(maxBytes);
    const written = sBuf.write(suffix, 0, maxBytes, 'utf8');
    return sBuf.toString('utf8', 0, written);
  }

  const targetBytes = maxBytes - suffixBytes;
  const buf = Buffer.allocUnsafe(targetBytes);
  const written = buf.write(str, 0, targetBytes, 'utf8');
  return buf.toString('utf8', 0, written) + suffix;
}

const RECORD_TYPE_HEAD = /^\s*\{"type":"([\w.:-]{1,64})"/;

function formatByteLimit(bytes: number): string {
  if (bytes >= 1024 * 1024 && bytes % (1024 * 1024) === 0) return `${bytes / (1024 * 1024)} MiB`;
  if (bytes >= 1024 && bytes % 1024 === 0) return `${bytes / 1024} KiB`;
  return `${bytes} bytes`;
}

/**
 * Decodes newline-delimited UTF-8 records with a per-line byte ceiling (`null` turns the byte
 * ceiling off while keeping Node.js's maximum string length guard).
 * Chunks are collected without quadratic concatenation or rescanning and released before each callback or overflow error.
 */
export function createLineDecoder(onLine: (line: string) => void, maxBytes: number | null = 512 * 1024, options: LineDecoderOptions = {}) {
  const maxStringLength =
    options.maxStringLength !== undefined ? Math.min(options.maxStringLength, MAX_LINE_STRING_LENGTH) : MAX_LINE_STRING_LENGTH;
  const hintSuffix = options.limitHint ? ` ${options.limitHint}` : '';
  const decoder = new StringDecoder('utf8');
  const chunks: string[] = [];
  let pendingBytes = 0;
  let pendingChars = 0;

  function reset() {
    chunks.length = 0;
    pendingBytes = 0;
    pendingChars = 0;
  }

  function extractRecordType(piece: string): string | undefined {
    return RECORD_TYPE_HEAD.exec(chunks.length > 0 ? chunks[0]! : piece)?.[1];
  }

  function takeLine(tail: string): string {
    if (chunks.length === 0) return tail;
    chunks.push(tail);
    const joined = chunks.join('');
    chunks.length = 0;
    return joined;
  }

  function consume(text: string) {
    let start = 0;
    for (;;) {
      const end = text.indexOf('\n', start);
      const piece = end < 0 ? (start === 0 ? text : text.slice(start)) : text.slice(start, end);
      let size = 0;
      if (maxBytes !== null) {
        size = Buffer.byteLength(piece);
        if (pendingBytes + size > maxBytes) {
          const recordType = extractRecordType(piece);
          reset();
          const limit = formatByteLimit(maxBytes);
          throw new BufferLimitError(
            recordType
              ? `CLI record (type ${recordType}) exceeds the ${limit} UTF-8 byte limit.${hintSuffix}`
              : `CLI record exceeds the ${limit} UTF-8 byte limit.${hintSuffix}`,
          );
        }
      }
      if (pendingChars + piece.length > maxStringLength) {
        const recordType = extractRecordType(piece);
        reset();
        throw new BufferLimitError(
          recordType
            ? `CLI record (type ${recordType}) exceeds the Node.js maximum string length (${maxStringLength} characters).`
            : `CLI record exceeds the Node.js maximum string length (${maxStringLength} characters).`,
        );
      }
      if (end < 0) {
        if (piece.length > 0) {
          chunks.push(piece);
          pendingBytes += size;
          pendingChars += piece.length;
        }
        return;
      }
      const rawLine = takeLine(piece);
      pendingBytes = 0;
      pendingChars = 0;
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (line.trim()) onLine(line);
      start = end + 1;
    }
  }
  return {
    push(chunk: Buffer) {
      if (chunk.byteLength <= MAX_DECODE_SLICE_BYTES) {
        consume(decoder.write(chunk));
        return;
      }
      for (let offset = 0; offset < chunk.byteLength; offset += MAX_DECODE_SLICE_BYTES) {
        consume(decoder.write(chunk.subarray(offset, offset + MAX_DECODE_SLICE_BYTES)));
      }
    },
    finish() {
      consume(decoder.end());
      const trailing = takeLine('');
      reset();
      if (trailing.trim()) onLine(trailing);
    },
  };
}
