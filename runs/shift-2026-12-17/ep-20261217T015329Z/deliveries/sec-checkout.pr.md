# Security findings in src/checkout.js

Ticket `sec-checkout`, 1 try, Quality Gate **OK** (sonarqube-cloud), re-runs 60% stable on this branch.

## Resolved
- javascript:S1523 src/checkout.js:11 — Make sure that this dynamic injection or execution of code is safe.
- javascript:S2245 src/checkout.js:19 — Make sure that using this pseudorandom number generator is safe here.

## Diff
```diff
target-fixture/src/checkout.js | 19 +++++++++++++------
 1 file changed, 13 insertions(+), 6 deletions(-)

diff --git a/target-fixture/src/checkout.js b/target-fixture/src/checkout.js
index 4c4541b..52fad66 100644
--- a/target-fixture/src/checkout.js
+++ b/target-fixture/src/checkout.js
@@ -1,14 +1,19 @@
 import { execSync } from 'node:child_process';
+import { randomInt } from 'node:crypto';
 
 const API_PASSWORD = 'nightshift-fixture-pass';
 
-const DISCOUNTS = { TEN: '-10', HALF: '*0.5', VIP: '*0.8' };
-
 export function applyDiscount(total, code) {
-  if (!(code in DISCOUNTS)) {
-    return total;
+  switch (code) {
+    case 'TEN':
+      return total - 10;
+    case 'HALF':
+      return total * 0.5;
+    case 'VIP':
+      return total * 0.8;
+    default:
+      return total;
   }
-  return eval(total + DISCOUNTS[code]);
 }
 
 export function archiveOrder(orderId) {
@@ -16,7 +21,9 @@ export function archiveOrder(orderId) {
 }
 
 export function newOrderToken() {
-  return Math.random().toString(36).slice(2, 12);
+  // Sample two chunks to keep each range within randomInt's 48-bit limit.
+  const chunk = () => randomInt(36 ** 5).toString(36).padStart(5, '0');
+  return chunk() + chunk();
 }
 
 export function paymentHeaders() {
```
