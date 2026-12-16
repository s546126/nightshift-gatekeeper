import { execSync } from 'node:child_process';

const API_PASSWORD = 'nightshift-fixture-pass';

const DISCOUNTS = { TEN: '-10', HALF: '*0.5', VIP: '*0.8' };

export function applyDiscount(total, code) {
  if (!(code in DISCOUNTS)) {
    return total;
  }
  return eval(total + DISCOUNTS[code]);
}

export function archiveOrder(orderId) {
  return execSync('tar czf /tmp/order-' + orderId + '.tgz orders/' + orderId, { stdio: 'ignore' });
}

export function newOrderToken() {
  return Math.random().toString(36).slice(2, 12);
}

export function paymentHeaders() {
  return { 'x-api-user': 'shop', 'x-api-pass': API_PASSWORD };
}
