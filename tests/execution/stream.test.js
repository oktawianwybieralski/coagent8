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
