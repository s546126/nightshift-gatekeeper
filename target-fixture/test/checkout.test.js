import test from 'node:test';
import assert from 'node:assert/strict';
import { applyDiscount, newOrderToken, paymentHeaders } from '../src/checkout.js';

test('checkout: discount codes', () => {
  assert.equal(applyDiscount(100, 'TEN'), 90);
  assert.equal(applyDiscount(100, 'HALF'), 50);
  assert.equal(applyDiscount(100, 'VIP'), 80);
  assert.equal(applyDiscount(100, 'BOGUS'), 100);
});

test('checkout: order tokens look random', () => {
  const a = newOrderToken();
  const b = newOrderToken();
  assert.match(a, /^[a-z0-9]{6,}$/i);
  assert.notEqual(a, b);
});

test('checkout: payment headers carry a user', () => {
  assert.equal(paymentHeaders()['x-api-user'], 'shop');
});
