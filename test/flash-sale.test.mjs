// Runs ClaimGate and the claim controller from the flash sale case study
// against a real Redis server, so the Lua scripts and the release path are
// tested, not only linted. Laravel is replaced by the stubs in
// test/flash-sale/stubs.php.
//
// Needs PHP and Redis. Redis is looked for at REDIS_HOST:REDIS_PORT
// (default 127.0.0.1:6379); the test uses database 15 and deletes its keys.
// Without Redis the test is skipped, unless REQUIRE_REDIS=1 (as in CI).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanMarkdown } from '../scripts/lib.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const host = process.env.REDIS_HOST || '127.0.0.1';
const port = Number(process.env.REDIS_PORT) || 6379;

function redisAnswers() {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port, timeout: 1000 });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.once('connect', () => socket.write('PING\r\n'));
    socket.once('data', (data) => done(data.toString().startsWith('+PONG')));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

function phpAvailable() {
  try {
    execFileSync('php', ['-v'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

let skip = false;
if (!phpAvailable()) skip = 'PHP is not installed';
else if (!(await redisAnswers())) skip = `no Redis at ${host}:${port}`;
if (skip && process.env.REQUIRE_REDIS === '1') throw new Error(`flash sale test cannot run: ${skip}`);

function snippet(blocks, marker) {
  const block = blocks.find((b) => b.lang === 'php' && b.code.includes(marker));
  assert.ok(block, `no PHP block with ${marker} in the flash sale case study`);
  return block.code;
}

test('flash sale: a released claim makes the unit buyable again, once', { skip }, () => {
  const { blocks } = scanMarkdown(readFileSync(join(root, 'case-studies/04-flash-sale.md'), 'utf8'));
  const dir = mkdtempSync(join(tmpdir(), 'sd-flash-sale-'));
  try {
    writeFileSync(join(dir, 'gate.php'), snippet(blocks, 'class ClaimGate'));
    writeFileSync(join(dir, 'controller.php'), snippet(blocks, 'class ClaimFlashSaleController'));
    const output = execFileSync(
      'php',
      [join(root, 'test/flash-sale/scenario.php'), join(dir, 'gate.php'), join(dir, 'controller.php'), host, String(port)],
      { encoding: 'utf8' },
    );
    const { steps, orders } = JSON.parse(output);
    const view = Object.fromEntries(steps.map(([name, response, state]) => [name, { response, ...state }]));

    assert.deepEqual(view, {
      'user 1 claims the last unit': { response: [201, 'claimed'], stock: '0', buyers: ['1'], sold_out: false },
      'user 1 claims again': { response: [409, 'You have already claimed this deal.'], stock: '0', buyers: ['1'], sold_out: false },
      'user 2 claims': { response: [409, 'Sold out'], stock: '0', buyers: ['1'], sold_out: true },
      'user 1 does not pay: release': { response: null, stock: '1', buyers: [], sold_out: false },
      'the same claim is released twice': { response: null, stock: '1', buyers: [], sold_out: false },
      'user 2 claims the returned unit': { response: [201, 'claimed'], stock: '0', buyers: ['2'], sold_out: false },
      'user 3 claims': { response: [409, 'Sold out'], stock: '0', buyers: ['2'], sold_out: true },
    });
    assert.equal(orders, 2, 'one queued order per successful claim');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
