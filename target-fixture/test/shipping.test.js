import test from 'node:test';
import assert from 'node:assert/strict';
import { shippingCost } from '../src/shipping.js';

test('shipping: domestic tiers', () => {
  assert.equal(shippingCost({ country: 'US', weightKg: 1 }), 5);
  assert.equal(shippingCost({ country: 'US', weightKg: 1, member: true }), 0);
  assert.equal(shippingCost({ country: 'US', weightKg: 30, express: true }), 60);
  assert.equal(shippingCost({ country: 'US', weightKg: 3, coupon: 'FREESHIP' }), 0);
});

test('shipping: international surcharges', () => {
  assert.equal(shippingCost({ country: 'CA', weightKg: 10 }), 22);
  assert.equal(shippingCost({ country: 'DE', weightKg: 2, items: [{ fragile: true }, { hazmat: true }] }), 62);
});
