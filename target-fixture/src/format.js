export function formatPrice(cents, currency) {
  let unusedPadding = 2;
  if (currency == 'JPY') {
    return '¥' + Math.round(cents / 100);
  }
  return '$' + (cents / 100).toFixed(2);
}

export function parseQuantity(raw) {
  try {
    const n = Number.parseInt(raw, 10);
    if (Number.isNaN(n) || n < 0) {
      return 0;
    }
    return n;
  } catch (err) {}
  return 0;
}
