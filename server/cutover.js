// WEB-612 cutover: owner da chuyen sang Dunvex v2 thi app cu chi doc.
// Bat bang env DUNVEX_CUTOVER_OWNER_IDS=owner1,owner2 (rong = tat, khong doi hanh vi).
// Rollback: bo owner khoi env roi restart server.
import { resolveSession } from './auth-session.js';
import * as db from './db.js';

const SUPER_ADMIN_EMAIL = 'dunvex.green@gmail.com';
const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// Duong dang nhap/dang xuat phai qua duoc de con doc du lieu cu.
// Moi duong ghi du lieu nghiep vu deu bi chan o middleware nay truoc router.
const ALLOW_PATH_PREFIXES = ['/auth/'];

export function parseCutoverOwnerIds(raw) {
  return new Set(String(raw || '').split(',').map((s) => s.trim()).filter(Boolean));
}

function lookupApiKeyOwner(apiKey) {
  if (!apiKey) return '';
  try {
    const keys = db.getAll('api_keys') || [];
    const doc = keys.find((k) => k.key === apiKey && k.enabled === true);
    return doc ? (doc.ownerId || doc.id || '') : '';
  } catch {
    return '';
  }
}

export function requestOwnerId(req, resolveSessionFn = resolveSession, lookupFn = lookupApiKeyOwner) {
  const headerOwner = req.headers?.['x-owner-id'] || '';
  const authHeader = req.headers?.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    const session = resolveSessionFn(authHeader.split('Bearer ')[1]);
    if (session?.user) {
      const user = session.user;
      if (user.email === SUPER_ADMIN_EMAIL && headerOwner) return headerOwner;
      return user.ownerId || user.uid || '';
    }
  }
  if (headerOwner) return headerOwner;
  const apiKey = req.headers?.['x-api-key'] || '';
  const byKey = lookupFn(apiKey);
  if (byKey) return byKey;
  if (req.query?.ownerId) return String(req.query.ownerId);
  if (req.body?.ownerId) return String(req.body.ownerId);
  return '';
}

export function createCutoverMiddleware(options = {}) {
  const fixedOwnerIds = options.ownerIds || null;
  const resolveSessionFn = options.resolveSessionFn || resolveSession;
  const lookupFn = options.lookupFn || lookupApiKeyOwner;
  return function cutoverMiddleware(req, res, next) {
    const ownerIds = fixedOwnerIds || parseCutoverOwnerIds(process.env.DUNVEX_CUTOVER_OWNER_IDS);
    if (!ownerIds.size) return next();
    if (READ_METHODS.has(String(req.method || '').toUpperCase())) return next();
    const path = String(req.path || req.url || '').split('?')[0];
    if (ALLOW_PATH_PREFIXES.some((p) => path.startsWith(p))) return next();
    const ownerId = requestOwnerId(req, resolveSessionFn, lookupFn);
    if (!ownerId || !ownerIds.has(ownerId)) return next();
    return res.status(423).json({
      error: 'Cửa hàng đã chuyển sang Dunvex v2 (v2.dunvex.com). App cũ chỉ còn xem, không ghi được nữa.',
      code: 'CUTOVER_READ_ONLY',
    });
  };
}

export const cutoverMiddleware = createCutoverMiddleware();
