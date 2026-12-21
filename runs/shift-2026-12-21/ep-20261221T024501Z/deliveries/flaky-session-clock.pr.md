# Flaky test: session: lifetime is exactly the ttl

Ticket `flaky-session-clock`, 1 try, Quality Gate **OK** (sonarqube-cloud), re-runs 70% stable on this branch.

## Resolved
- flaky test: session: lifetime is exactly the ttl

## Diff
```diff
target-fixture/src/session.js | 5 +++--
 1 file changed, 3 insertions(+), 2 deletions(-)

diff --git a/target-fixture/src/session.js b/target-fixture/src/session.js
index 1454d49..69ab967 100644
--- a/target-fixture/src/session.js
+++ b/target-fixture/src/session.js
@@ -4,11 +4,12 @@ export function createSessionStore({ clock = Date.now, ttlMs = 60_000 } = {}) {
   return {
     createSession(userId) {
       seq += 1;
+      const issuedAt = clock();
       const session = {
         id: `s${seq}`,
         userId,
-        issuedAt: clock(),
-        expiresAt: clock() + ttlMs,
+        issuedAt,
+        expiresAt: issuedAt + ttlMs,
       };
       sessions.set(session.id, session);
       return session;
```
