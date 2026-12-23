const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createLineDecoder, truncateToByteLength } = require('../../src/execution/runtime/stream.ts');
const { MAX_EVENT_LINE_BYTES } = require('../../src/execution/process.ts');

test('truncateToByteLength truncates safely along UTF-8 multi-byte boundaries', () => {
  const polish = 'zażółć gęślą jaźń';
  const emoji = '😀🎉🚀🔥💎';

  // Never corrupts Polish characters
  for (let limit = 0; limit <= Buffer.byteLength(polish, 'utf8') + 5; limit++) {
    const truncated = truncateToByteLength(polish, limit);
    assert.ok(Buffer.byteLength(truncated, 'utf8') <= limit);
    assert.ok(!truncated.includes('\uFFFD'), `Limit ${limit} produced replacement character`);
  }

  // Never corrupts 4-byte UTF-8 emoji
  for (let limit = 0; limit <= Buffer.byteLength(emoji, 'utf8') + 5; limit++) {
    const truncated = truncateToByteLength(emoji, limit);
    assert.ok(Buffer.byteLength(truncated, 'utf8') <= limit);
    assert.ok(!truncated.includes('\uFFFD'), `Limit ${limit} produced replacement character`);
  }

  // Suffix handling
  const withSuffix = truncateToByteLength('abcdefghijklmnopqrstuvwxyz', 15, '...[trunc]');
  assert.ok(Buffer.byteLength(withSuffix, 'utf8') <= 15);
  assert.ok(withSuffix.endsWith('...[trunc]'));
});

test('truncateToByteLength handles fast-path, emoji, and large strings efficiently', () => {
  const polish = 'zażółć gęślą jaźń';
  const emoji = '😀🎉🚀🔥💎';

  // Fast-path: within budget returns unchanged
  assert.equal(truncateToByteLength(polish, 100), polish);
  assert.equal(truncateToByteLength(emoji, 100), emoji);

  // Exact bounds check without corruption
  for (let limit = 0; limit <= Buffer.byteLength(polish, 'utf8') + 5; limit++) {
    const res = truncateToByteLength(polish, limit);
    assert.ok(Buffer.byteLength(res, 'utf8') <= limit);
    assert.ok(!res.includes('\uFFFD'), `Limit ${limit} corrupted Polish character`);
  }

  for (let limit = 0; limit <= Buffer.byteLength(emoji, 'utf8') + 5; limit++) {
    const res = truncateToByteLength(emoji, limit);
    assert.ok(Buffer.byteLength(res, 'utf8') <= limit);
    assert.ok(!res.includes('\uFFFD'), `Limit ${limit} corrupted emoji sequence`);
  }

  // Large string truncation with custom suffix
  const largeText = 'CoAgent8 High-Performance Architecture '.repeat(500);
  const truncated = truncateToByteLength(largeText, 200, '...[perf]');
  assert.ok(Buffer.byteLength(truncated, 'utf8') <= 200);
  assert.ok(truncated.endsWith('...[perf]'));
});

test('#331/#334: createLineDecoder decodes 10 MiB in 64 KiB chunks linearly and releases buffers', () => {
  const lines = [];
  const decoder = createLineDecoder(line => lines.push(line), MAX_EVENT_LINE_BYTES);
  const payload = 'a'.repeat(10 * 1024 * 1024);
  const record = Buffer.from(`${JSON.stringify({ type: 'user', content: payload })}\n`, 'utf8');
  const chunkSize = 64 * 1024;
  const started = performance.now();
  for (let offset = 0; offset < record.length; offset += chunkSize) {
    decoder.push(record.subarray(offset, offset + chunkSize));
  }
  decoder.finish();
  const elapsedMs = performance.now() - started;
  assert.equal(lines.length, 1);
  assert.equal(lines[0].length, record.length - 1);
  assert.ok(elapsedMs < 1500, `Expected linear-time decoding well under 1.5s, took ${elapsedMs.toFixed(1)}ms`);
});

test('#334: createLineDecoder BUFFER_LIMIT names the size limit and first-key type without retaining oversized chunks', () => {
  assert.throws(
    () =>
      createLineDecoder(() => {}, 16 * 1024 * 1024).push(Buffer.from('{"type":"user","content":"' + 'x'.repeat(16 * 1024 * 1024) + '"}')),
    err =>
      err.code === 'BUFFER_LIMIT' && err.message.includes('16 MiB') && /\btype user\b/.test(err.message) && !err.message.includes('xxx'),
  );

  // When "type" is not the first key (e.g. Codex method, nested object, or later key), no type or content is reported;
  // subsequent small lines still work because state was reset.
  const noFirstTypeDecoder = createLineDecoder(line => assert.equal(line, '{"ok":true}'), 64);
  for (const record of [
    '{"method":"item/completed","params":"' + 'z'.repeat(80) + '"}',
    '{"id":"1","type":"later","content":"' + 'z'.repeat(80) + '"}',
    '{"message":{"type":"nested"},"content":"' + 'z'.repeat(80) + '"}',
  ]) {
    assert.throws(
      () => noFirstTypeDecoder.push(Buffer.from(record)),
      err =>
        err.code === 'BUFFER_LIMIT' && err.message === 'CLI record exceeds the 64 bytes UTF-8 byte limit.' && !err.message.includes('zzz'),
    );
  }
  noFirstTypeDecoder.push(Buffer.from('{"ok":true}\n'));
  noFirstTypeDecoder.finish();

  assert.throws(
    () =>
      createLineDecoder(() => {}, 512 * 1024).push(
        Buffer.from('{"type":"sk-secret value with spaces","x":"' + 'y'.repeat(512 * 1024) + '"}'),
      ),
    err =>
      err.code === 'BUFFER_LIMIT' &&
      err.message === 'CLI record exceeds the 512 KiB UTF-8 byte limit.' &&
      !err.message.includes('sk-secret'),
  );
});

test('#341: createLineDecoder supports null byte bound, injectable string ceiling, and optional limitHint', () => {
  const { EVENT_LINE_LIMIT_HINT } = require('../../src/execution/process.ts');

  // With limitHint set on a finite byte bound, the hint is appended; without it, no hint appears.
  assert.throws(
    () =>
      createLineDecoder(() => {}, 1024 * 1024, { limitHint: EVENT_LINE_LIMIT_HINT }).push(
        Buffer.from('{"type":"user","x":"' + 'a'.repeat(1024 * 1024) + '"}'),
      ),
    err =>
      err.code === 'BUFFER_LIMIT' && err.message === `CLI record (type user) exceeds the 1 MiB UTF-8 byte limit. ${EVENT_LINE_LIMIT_HINT}`,
  );

  // With maxBytes null, a 20 MiB line (>16 MiB default) decodes linearly in 64 KiB chunks.
  const largeLines = [];
  const unbounded = createLineDecoder(line => largeLines.push(line), null);
  const payload = 'b'.repeat(20 * 1024 * 1024);
  const record = Buffer.from(`${JSON.stringify({ type: 'tool_result', content: payload })}\n`, 'utf8');
  const chunkSize = 64 * 1024;
  const started = performance.now();
  for (let offset = 0; offset < record.length; offset += chunkSize) {
    unbounded.push(record.subarray(offset, offset + chunkSize));
  }
  unbounded.finish();
  const elapsedMs = performance.now() - started;
  assert.equal(largeLines.length, 1);
  assert.equal(largeLines[0].length, record.length - 1);
  assert.ok(elapsedMs < 3000, `Expected linear-time decoding well under 3s, took ${elapsedMs.toFixed(1)}ms`);

  // With maxBytes null and an injectable string-length ceiling, lines up to the ceiling pass
  // and a line exceeding it throws BufferLimitError before joining, without limitHint, and resets state.
  const seen = [];
  const capped = createLineDecoder(line => seen.push(line), null, {
    maxStringLength: 100,
    limitHint: EVENT_LINE_LIMIT_HINT,
  });
  const exact = 'a'.repeat(100);
  capped.push(Buffer.from(exact.slice(0, 40)));
  capped.push(Buffer.from(exact.slice(40) + '\n'));
  assert.deepEqual(seen, [exact]);

  const over = '{"type":"tool_result","x":"' + 'z'.repeat(80) + '"}\n';
  assert.ok(over.length - 1 > 100);
  assert.throws(
    () => {
      capped.push(Buffer.from(over.slice(0, 50)));
      capped.push(Buffer.from(over.slice(50)));
    },
    err =>
      err.code === 'BUFFER_LIMIT' &&
      err.message === 'CLI record (type tool_result) exceeds the Node.js maximum string length (100 characters).' &&
      !err.message.includes('limits.maxEventLineMiB') &&
      !err.message.includes('zzz'),
  );

  // Subsequent small lines still decode after reset.
  capped.push(Buffer.from('{"ok":true}\n'));
  capped.finish();
  assert.deepEqual(seen, [exact, '{"ok":true}']);
});
