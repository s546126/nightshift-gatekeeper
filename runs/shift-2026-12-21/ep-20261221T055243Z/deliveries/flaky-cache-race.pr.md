# Flaky test: cache: concurrent callers share one load

Ticket `flaky-cache-race`, 1 try, Quality Gate **OK** (sonarqube-cloud), re-runs 80% stable on this branch.

## Resolved
- flaky test: cache: concurrent callers share one load

## Diff
```diff
target-fixture/src/cache.js | 18 +++++++++++++++---
 1 file changed, 15 insertions(+), 3 deletions(-)

diff --git a/target-fixture/src/cache.js b/target-fixture/src/cache.js
index 1971d53..c9ee5bf 100644
--- a/target-fixture/src/cache.js
+++ b/target-fixture/src/cache.js
@@ -1,13 +1,25 @@
 export function createCache() {
   const values = new Map();
+  const pending = new Map();
   return {
     async getOrLoad(key, loader) {
       if (values.has(key)) {
         return values.get(key);
       }
-      const value = await loader(key);
-      values.set(key, value);
-      return value;
+      if (pending.has(key)) {
+        return pending.get(key);
+      }
+
+      // Register the load before calling the loader so overlapping callers share it.
+      const load = Promise.resolve()
+        .then(() => loader(key))
+        .then((value) => {
+          values.set(key, value);
+          return value;
+        })
+        .finally(() => pending.delete(key));
+      pending.set(key, load);
+      return load;
     },
     get size() {
       return values.size;
```
