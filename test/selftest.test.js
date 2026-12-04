import test from 'node:test';
import assert from 'node:assert/strict';
import { runSelfTest } from '../src/lib/selftest.js';

test('runs the end-to-end self test', async () => {
  const result = await runSelfTest();
  assert.equal(result.ok, true, result.checks.filter((check) => !check.ok).map((check) => check.name).join(', '));
  assert.ok(result.checks.length >= 12);
});
