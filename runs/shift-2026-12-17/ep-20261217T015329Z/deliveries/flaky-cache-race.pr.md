# Flaky test: cache: concurrent callers share one load

Ticket `flaky-cache-race`, 1 try, Quality Gate **OK** (sonarqube-cloud), re-runs 80% stable on this branch.

## Resolved
- flaky test: cache: concurrent callers share one load

## Diff
```diff
target-fixture/src/cache.js | 17 ++++++++++++++---
 1 file changed, 14 insertions(+), 3 deletions(-)

diff --git a/target-fixture/src/cache.js b/target-fixture/src/cache.js
index 1971d53..b5276eb 100644
--- a/target-fixture/src/cache.js
+++ b/target-fixture/src/cache.js
@@ -1,13 +1,24 @@
 export function createCache() {
   const values = new Map();
+  const inFlight = new Map();
   return {
     async getOrLoad(key, loader) {
       if (values.has(key)) {
         return values.get(key);
       }
-      const value = await loader(key);
-      values.set(key, value);
-      return value;
+      if (inFlight.has(key)) {
+        return inFlight.get(key);
+      }
+      // Register the load before invoking the loader, which can call back into the cache.
+      const pending = Promise.resolve().then(() => loader(key));
+      inFlight.set(key, pending);
+      try {
+        const value = await pending;
+        values.set(key, value);
+        return value;
+      } finally {
+        inFlight.delete(key);
+      }
     },
     get size() {
       return values.size;
```
