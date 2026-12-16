export function createSessionStore({ clock = Date.now, ttlMs = 60_000 } = {}) {
  const sessions = new Map();
  let seq = 0;
  return {
    createSession(userId) {
      seq += 1;
      const session = {
        id: `s${seq}`,
        userId,
        issuedAt: clock(),
        expiresAt: clock() + ttlMs,
      };
      sessions.set(session.id, session);
      return session;
    },
    isExpired(session, now = clock()) {
      return now >= session.expiresAt;
    },
    get size() {
      return sessions.size;
    },
  };
}
