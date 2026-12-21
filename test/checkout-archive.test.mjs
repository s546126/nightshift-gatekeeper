import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { archiveOrder } from '../target-fixture/src/checkout.js';
import { tmpDir } from './_helpers.mjs';

test('checkout archives one order and removes partial archives on failure', (t) => {
  const dir = tmpDir('order-archive');
  const oldCwd = process.cwd();
  const oldTmpDir = process.env.TMPDIR;
  t.after(() => {
    process.chdir(oldCwd);
    if (oldTmpDir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = oldTmpDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const archives = path.join(dir, 'archives');
  fs.mkdirSync(archives);
  process.env.TMPDIR = archives;
  process.chdir(dir);
  for (const id of ['order-1', 'order-2']) {
    const order = path.join('orders', id);
    fs.mkdirSync(order, { recursive: true });
    fs.writeFileSync(path.join(order, 'receipt.txt'), id);
  }

  const archive = archiveOrder('order-1');
  assert.equal(path.dirname(path.dirname(archive)), archives);
  const members = execFileSync('/usr/bin/tar', ['-tzf', archive], { encoding: 'utf8' }).trim().split('\n');
  assert.deepEqual(members, ['orders/order-1/', 'orders/order-1/receipt.txt']);
  const receipt = execFileSync('/usr/bin/tar', ['-xOzf', archive, '--', 'orders/order-1/receipt.txt'], { encoding: 'utf8' });
  assert.equal(receipt, 'order-1');

  assert.throws(() => archiveOrder('missing-order'), /Could not archive order/);
  assert.deepEqual(fs.readdirSync(archives), [path.basename(path.dirname(archive))]);
  assert.ok(fs.existsSync(archive));
});
