import assert from 'node:assert/strict';
import test from 'node:test';
import { capDiagnostics } from '../src/pipeline/feedback.js';

test('retry feedback keeps short diagnostics whole', () => {
  assert.equal(capDiagnostics(['3:1: error: unknown identifier foo', '4:2: warning: unused']),
    '3:1: error: unknown identifier foo\n4:2: warning: unused');
});

test('one huge diagnostic cannot fill a retry prompt', () => {
  // A megabyte of Lean output once went into a retry prompt whole, and the
  // retry failed on the run's token budget instead of repairing anything.
  const out = capDiagnostics(['3:1: error: type mismatch', 'y'.repeat(1_000_000)]);
  assert.ok(out.length < 5_000);
  assert.match(out, /^3:1: error: type mismatch/);
  assert.match(out, /996000 more characters omitted/);
});

test('past the total, diagnostics are counted, not quoted', () => {
  const out = capDiagnostics(Array.from({ length: 20 }, (_, i) => `${i}: ${'z'.repeat(2_000)}`), 4_000, 10_000);
  assert.ok(out.length <= 10_100);
  assert.match(out, /^0: /);
  assert.match(out, /\[\d+ more diagnostics omitted\]$/);
});
