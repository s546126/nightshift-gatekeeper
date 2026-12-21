import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const API_PASSWORD = 'nightshift-fixture-pass';

const DISCOUNTS = new Map([
  ['TEN', (total) => total - 10],
  ['HALF', (total) => total * 0.5],
  ['VIP', (total) => total * 0.8],
]);

export function applyDiscount(total, code) {
  const discount = DISCOUNTS.get(code);
  return discount ? discount(total) : total;
}

export function archiveOrder(orderId) {
  if (typeof orderId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(orderId)) {
    throw new TypeError('Invalid order identifier');
  }
  const dir = mkdtempSync(join(tmpdir(), 'nightshift-order-'));
  const archive = join(dir, 'order.tgz');
  try {
    execFileSync('/usr/bin/tar', ['-czf', archive, '--', `orders/${orderId}`], { env: { PATH: '/usr/bin:/bin' }, stdio: 'ignore' });
    return archive;
  } catch {
    rmSync(dir, { recursive: true, force: true });
    throw new Error('Could not archive order');
  }
}

export function newOrderToken() {
  return randomBytes(8).toString('hex');
}

export function paymentHeaders() {
  return { 'x-api-user': 'shop', 'x-api-pass': API_PASSWORD };
}
