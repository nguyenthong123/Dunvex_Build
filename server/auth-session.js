import crypto from 'node:crypto';
import * as db from './db.js';

export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// PERF-08: cache resolveSession 30s theo tokenHash để mỗi request không phải
// đọc SQLite 2 lần (sessions + users). Entry vẫn kiểm tra expiresAt của
// session khi dùng; revoke và mọi thay đổi users/sessions đều xoá cache.
const SESSION_CACHE_TTL_MS = 30_000;
const SESSION_CACHE_MAX = 1000;
const sessionCache = new Map(); // tokenHash -> { user, userId, expiresAt, cachedAt }

function cacheSession(id, user, userId, expiresAt, now) {
  if (sessionCache.size >= SESSION_CACHE_MAX) {
    for (const [key, entry] of sessionCache) {
      if (now - entry.cachedAt >= SESSION_CACHE_TTL_MS) sessionCache.delete(key);
    }
    if (sessionCache.size >= SESSION_CACHE_MAX) sessionCache.clear();
  }
  sessionCache.set(id, { user: structuredClone(user), userId, expiresAt, cachedAt: now });
}

/** Xoá cache session của 1 user, hoặc toàn bộ nếu không truyền userId. */
export function invalidateSessionCache(userId) {
  if (!userId) {
    sessionCache.clear();
    return;
  }
  for (const [key, entry] of sessionCache) {
    if (entry.userId === userId) sessionCache.delete(key);
  }
}

// User bị sửa/xoá (đổi role, ownerId, khoá tài khoản...) hoặc session bị
// tạo/thu hồi ở bất kỳ đường nào qua db.js đều làm cache cũ hết hiệu lực.
// Sự kiện trong transaction chỉ tới sau commit nên không xoá cache quá sớm.
db.dbEvents.on('change', (data) => {
  if (data.collection === 'users' || data.collection === 'sessions') {
    sessionCache.clear();
  }
});

function tokenHash(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function publicUser(user) {
  const { password, ...safeUser } = user;
  return {
    ...safeUser,
    uid: user.uid || user.id,
    ownerId: user.ownerId || user.uid || user.id,
  };
}

export function createSession(user, now = Date.now()) {
  const token = crypto.randomBytes(32).toString('base64url');
  const id = tokenHash(token);
  const safeUser = publicUser(user);
  const session = {
    id,
    tokenHash: id,
    userId: user.id || user.uid,
    uid: safeUser.uid,
    ownerId: safeUser.ownerId,
    email: safeUser.email || '',
    role: safeUser.role || 'staff',
    expiresAt: new Date(now + SESSION_TTL_MS).toISOString(),
    createdAt: new Date(now).toISOString(),
  };

  db.create('sessions', session, id);
  // Nạp sẵn cache sau khi ghi (sự kiện 'sessions' ở trên đã xoá cache cũ).
  // Trong transaction chưa commit thì không nạp: rollback sẽ để lại cache
  // cho session không tồn tại.
  if (!db.inTransaction()) {
    cacheSession(id, safeUser, session.userId, session.expiresAt, now);
  }
  return { token, user: safeUser, expiresAt: session.expiresAt };
}

export function resolveSession(token, now = Date.now()) {
  if (!token || typeof token !== 'string') return null;
  const id = tokenHash(token);

  const cached = sessionCache.get(id);
  if (cached) {
    const fresh = now - cached.cachedAt < SESSION_CACHE_TTL_MS;
    const sessionAlive = new Date(cached.expiresAt).getTime() > now;
    if (fresh && sessionAlive) {
      // Trả bản sao để caller sửa req.user không làm bẩn cache.
      return { user: structuredClone(cached.user), expiresAt: cached.expiresAt };
    }
    sessionCache.delete(id);
  }

  const session = db.getById('sessions', id);
  if (!session) return null;

  if (new Date(session.expiresAt).getTime() <= now) {
    db.remove('sessions', id);
    return null;
  }

  const user = db.getById('users', session.userId);
  if (!user) return null;
  const safeUser = publicUser(user);
  if (!db.inTransaction()) {
    cacheSession(id, safeUser, session.userId, session.expiresAt, now);
  }
  return { user: safeUser, expiresAt: session.expiresAt };
}

export function revokeSession(token) {
  if (!token || typeof token !== 'string') return false;
  const id = tokenHash(token);
  sessionCache.delete(id);
  return db.remove('sessions', id);
}

export function revokeUserSessions(userId) {
  invalidateSessionCache(userId);
  // userId là virtual column có index — không quét toàn bảng sessions.
  const sessions = db.getAll('sessions', {
    where: [{ field: 'userId', op: '==', value: userId }],
  }) || [];
  let revoked = 0;
  for (const session of sessions) {
    sessionCache.delete(session.id);
    db.remove('sessions', session.id);
    revoked++;
  }
  return revoked;
}
