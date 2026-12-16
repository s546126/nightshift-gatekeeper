// The flaky detector sets NS_RUN_INDEX for every re-run so the "unlucky" runs are reproducible.
export function runIndex() {
  const raw = process.env.NS_RUN_INDEX;
  if (raw === undefined || raw === '') {
    return Math.floor(Math.random() * 10);
  }
  return Number.parseInt(raw, 10) || 0;
}
