# Security findings in src/checkout.js

Ticket `sec-checkout`, 1 try, Quality Gate **OK** (sonarqube-cloud), re-runs 60% stable on this branch.

## Resolved
- javascript:S1523 src/checkout.js:11 — Make sure that this dynamic injection or execution of code is safe.
- javascript:S2245 src/checkout.js:19 — Make sure that using this pseudorandom number generator is safe here.

## Diff
```diff
target-fixture/src/checkout.js | 14 ++++++++------
 1 file changed, 8 insertions(+), 6 deletions(-)

diff --git a/target-fixture/src/checkout.js b/target-fixture/src/checkout.js
index 4c4541b..736b549 100644
--- a/target-fixture/src/checkout.js
+++ b/target-fixture/src/checkout.js
@@ -1,14 +1,16 @@
 import { execSync } from 'node:child_process';
+import { randomInt } from 'node:crypto';
 
 const API_PASSWORD = 'nightshift-fixture-pass';
 
-const DISCOUNTS = { TEN: '-10', HALF: '*0.5', VIP: '*0.8' };
+const DISCOUNTS = {
+  TEN: (total) => total - 10,
+  HALF: (total) => total * 0.5,
+  VIP: (total) => total * 0.8,
+};
 
 export function applyDiscount(total, code) {
-  if (!(code in DISCOUNTS)) {
-    return total;
-  }
-  return eval(total + DISCOUNTS[code]);
+  return Object.hasOwn(DISCOUNTS, code) ? DISCOUNTS[code](total) : total;
 }
 
 export function archiveOrder(orderId) {
@@ -16,7 +18,7 @@ export function archiveOrder(orderId) {
 }
 
 export function newOrderToken() {
-  return Math.random().toString(36).slice(2, 12);
+  return Array.from({ length: 10 }, () => randomInt(36).toString(36)).join('');
 }
 
 export function paymentHeaders() {
```
