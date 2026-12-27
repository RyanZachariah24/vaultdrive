import type { FastifyRequest, FastifyReply } from 'fastify';
import type { VaultDatabase } from '../db/schema.js';
import type { AppConfig } from '../config.js';
import { hashToken } from './crypto.js';

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  role: 'admin' | 'member';
}

declare module 'fastify' {
  interface FastifyRequest {
    authUser: AuthUser | null;
    sessionTokenHash: string | null;
  }
}

export const SESSION_COOKIE_NAME = 'vaultdrive_session';

export async function attachAuthContext(
  db: VaultDatabase,
  config: AppConfig,
  request: FastifyRequest
): Promise<void> {
  request.authUser = null;
  request.sessionTokenHash = null;

  const rawCookie = request.cookies[SESSION_COOKIE_NAME];
  if (!rawCookie) return;

  const tokenHash = hashToken(rawCookie, config.sessionSecret);
  const now = Date.now();
  const row = await db.get<{
    id: string;
    email: string;
    name: string;
    role: 'admin' | 'member';
    expires_at: number;
  }>(
    `SELECT u.id, u.email, u.name, u.role, s.expires_at
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ?`,
    tokenHash
  );

  if (!row || row.expires_at <= now) {
    if (row) {
      await db.run('DELETE FROM sessions WHERE token_hash = ?', tokenHash);
    }
    return;
  }

  request.authUser = {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
  };
  request.sessionTokenHash = tokenHash;
}

export async function requireAuth(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (!request.authUser) {
    await reply.code(401).send({ error: 'Authentication required' });
  }
}

export async function requireAdmin(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (!request.authUser) {
    await reply.code(401).send({ error: 'Authentication required' });
    return;
  }
  if (request.authUser.role !== 'admin') {
    await reply.code(403).send({ error: 'Admin access required' });
  }
}

export function verifySameOriginCsrf(request: FastifyRequest): boolean {
  const method = request.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return true;
  }
  const forwardedHost = request.headers['x-forwarded-host'];
  const host =
    (Array.isArray(forwardedHost) ? forwardedHost[0] : forwardedHost) || request.headers.host;

  const origin = request.headers.origin;
  if (!origin) {
    const referer = request.headers.referer;
    if (!referer || !host) return true;
    try {
      return new URL(referer).host === host;
    } catch {
      return false;
    }
  }
  if (!host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}
