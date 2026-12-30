/**
 * The path as Git prints it, back to its bytes.
 *
 * @packageDocumentation
 */

/**
 * Undoes the C-style quoting of `core.quotePath`.
 * @param printed - A path as Git printed it: quoted, or as it is.
 * @returns The bytes of the path, which need not be valid UTF-8.
 */
export function unquotedPathBytes(printed: string): Buffer {
  if (!printed.startsWith('"')) return Buffer.from(printed);
  const escapes: Record<string, string> = { a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r' };
  const raw = printed
    .slice(1, -1)
    .replace(/\\([0-7]{3}|.)/g, (_, code: string) =>
      code.length === 3 ? String.fromCharCode(parseInt(code, 8)) : (escapes[code] ?? code),
    );
  return Buffer.from(raw, 'latin1');
}
