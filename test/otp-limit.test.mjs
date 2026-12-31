// Runs the OTP controller from the rate limiting chapter against parallel
// requests, so the limit is tested, not only linted. Needs PHP; skipped
// without it. Laravel is replaced by the stubs in test/otp-limit/scenario.php.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanMarkdown } from '../scripts/lib.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

let skip = false;
try {
  execFileSync('php', ['-v'], { stdio: 'ignore' });
} catch {
  skip = 'PHP is not installed';
}

test('OTP limit: parallel requests cannot send more codes than allowed', { skip }, () => {
  const { blocks } = scanMarkdown(readFileSync(join(root, 'docs/07-rate-limiting.md'), 'utf8'));
  const block = blocks.find((b) => b.lang === 'php' && b.code.includes('class SendOtpController'));
  assert.ok(block, 'no PHP block with class SendOtpController in the rate limiting chapter');
  const dir = mkdtempSync(join(tmpdir(), 'sd-otp-limit-'));
  try {
    writeFileSync(join(dir, 'controller.php'), block.code);
    const output = execFileSync('php', [join(root, 'test/otp-limit/scenario.php'), join(dir, 'controller.php')], { encoding: 'utf8' });
    assert.deepEqual(JSON.parse(output), { parallel: 3, blocked: [429, 429], owner: 3 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
