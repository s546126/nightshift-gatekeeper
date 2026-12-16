import test from 'node:test';
import assert from 'node:assert/strict';
import { formatPrice, parseQuantity } from '../src/format.js';

test('format: prices', () => {
  assert.equal(formatPrice(1999, 'USD'), '$19.99');
  assert.equal(formatPrice(1999, 'JPY'), '¥20');
});

test('format: quantities', () => {
  assert.equal(parseQuantity('3'), 3);
  assert.equal(parseQuantity('-1'), 0);
  assert.equal(parseQuantity('abc'), 0);
});
