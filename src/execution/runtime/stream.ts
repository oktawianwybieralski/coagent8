/**
 * Byte, stream, and decoding runtime primitives.
 *
 * @packageDocumentation
 */

import { StringDecoder } from 'node:string_decoder';
import { BufferLimitError } from '../../contracts/error.js';

export { BufferLimitError };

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
 * Decodes newline-delimited UTF-8 records with a strict per-line byte ceiling.
 * Chunks are collected without quadratic concatenation or rescanning and released before each callback or overflow error.
 */
export function createLineDecoder(onLine: (line: string) => void, maxBytes = 512 * 1024) {
  const decoder = new StringDecoder('utf8');
  const chunks: string[] = [];
  let pendingBytes = 0;

  function reset() {
    chunks.length = 0;
    pendingBytes = 0;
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
      const size = Buffer.byteLength(piece);
      if (pendingBytes + size > maxBytes) {
        const recordType = RECORD_TYPE_HEAD.exec(chunks.length > 0 ? chunks[0]! : piece)?.[1];
        reset();
        const limit = formatByteLimit(maxBytes);
        throw new BufferLimitError(
          recordType
            ? `CLI record (type ${recordType}) exceeds the ${limit} UTF-8 byte limit.`
            : `CLI record exceeds the ${limit} UTF-8 byte limit.`,
        );
      }
      if (end < 0) {
        if (piece.length > 0) {
          chunks.push(piece);
          pendingBytes += size;
        }
        return;
      }
      const rawLine = takeLine(piece);
      pendingBytes = 0;
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (line.trim()) onLine(line);
      start = end + 1;
    }
  }
  return {
    push(chunk: Buffer) {
      consume(decoder.write(chunk));
    },
    finish() {
      consume(decoder.end());
      const trailing = takeLine('');
      reset();
      if (trailing.trim()) onLine(trailing);
    },
  };
}
