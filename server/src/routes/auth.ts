import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { VaultDatabase } from '../db/schema.js';
import type { AppConfig } from '../config.js';
import {
  generateRandomToken,
  hashPassword,
  hashToken,
  isValidEmail,
  normalizeEmail,
  verifyPassword,
} from '../auth/crypto.js';
import { requireAdmin, requireAuth, SESSION_COOKIE_NAME } from '../auth/middleware.js';
import { logAudit } from '../auth/permissions.js';
import {
  buildOtpAuthUri,
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  verifyTotpCode,
} from '../auth/totp.js';
import { decryptSmallSecret, encryptSmallSecret } from '../storage/cryptoStorage.js';

const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 7; // 7 days
const MFA_CHALLENGE_TTL_MS = 1000 * 60 * 5; // 5 minutes

async function issueSessionCookie(
  db: VaultDatabase,
  config: AppConfig,
  userId: string,
  userAgent: string
): Promise<string> {
  const rawToken = generateRandomToken(32);
  const tokenHash = hashToken(rawToken, config.sessionSecret);
  const now = Date.now();
  await db.run(
    'INSERT INTO sessions (token_hash, user_id, expires_at, user_agent, created_at) VALUES (?, ?, ?, ?, ?)',
    tokenHash,
    userId,
    now + SESSION_TTL_MS,
    userAgent.slice(0, 250),
    now
  );
  return rawToken;
}

async function getUserTotpStatus(db: VaultDatabase, userId: string): Promise<boolean> {
  const row = await db.get<{ totp_enabled: number }>(
    'SELECT totp_enabled FROM users WHERE id = ?',
    userId
  );
  return Boolean(row?.totp_enabled);
}

export function registerAuthRoutes(
  app: FastifyInstance,
  db: VaultDatabase,
  config: AppConfig
): void {
  app.get('/api/auth/status', async (request) => {
    const countRow = await db.get<{ count: number }>('SELECT COUNT(*) AS count FROM users');
    const authUser = request.authUser
      ? {
          ...request.authUser,
          totpEnabled: await getUserTotpStatus(db, request.authUser.id),
        }
      : null;

    return {
      user: authUser,
      needsBootstrapAdmin: (countRow?.count ?? 0) === 0,
      registrationMode: config.registrationMode,
      storageDriver: config.storageDriver,
      databaseDriver: db.driver,
      maxChunkBytes: config.maxChunkBytes,
      encryptionEnabled: config.encryptionEnabled,
      compressionEnabled: config.compressionEnabled,
      hasMirror: Boolean(config.mirror.localDir || config.mirror.s3),
      clamavEnabled: Boolean(config.clamav.host),
    };
  });

  app.post(
    '/api/auth/register',
    { config: { rateLimit: { max: 20, timeWindow: '15 minutes' } } },
    async (request, reply) => {
      const body = (request.body ?? {}) as {
        email?: string;
        name?: string;
        password?: string;
        inviteCode?: string;
      };

      const email = normalizeEmail(body.email || '');
      const name = (body.name || '').trim().slice(0, 80);
      const password = body.password || '';

      if (!isValidEmail(email)) {
        return reply.code(400).send({ error: 'Valid email is required' });
      }
      if (!name || name.length < 2) {
        return reply.code(400).send({ error: 'Display name must be at least 2 characters' });
      }
      if (password.length < 8 || password.length > 200) {
        return reply.code(400).send({ error: 'Password must be 8–200 characters' });
      }

      const existingUser = await db.get('SELECT id FROM users WHERE email = ?', email);
      if (existingUser) {
        return reply.code(409).send({ error: 'An account with that email already exists' });
      }

      const countRow = await db.get<{ count: number }>('SELECT COUNT(*) AS count FROM users');
      const isBootstrapAdmin = (countRow?.count ?? 0) === 0;
      let inviteId: string | null = null;

      if (!isBootstrapAdmin && config.registrationMode === 'invite') {
        const code = (body.inviteCode || '').trim();
        if (!code) {
          return reply.code(403).send({ error: 'An invite code from an admin is required to register' });
        }
        const codeHash = hashToken(code, config.sessionSecret);
        const invite = await db.get<{
          id: string;
          email: string | null;
          expires_at: number;
          used_by: string | null;
        }>('SELECT id, email, expires_at, used_by FROM invites WHERE code_hash = ?', codeHash);

        if (!invite || invite.used_by || invite.expires_at <= Date.now()) {
          return reply.code(403).send({ error: 'Invite code is invalid or expired' });
        }
        if (invite.email && normalizeEmail(invite.email) !== email) {
          return reply.code(403).send({ error: 'Invite code was issued for a different email address' });
        }
        inviteId = invite.id;
      }

      const userId = crypto.randomUUID();
      const passwordHash = await hashPassword(password);
      const role: 'admin' | 'member' = isBootstrapAdmin ? 'admin' : 'member';
      const now = Date.now();

      await db.transaction(async (tx) => {
        await tx.run(
          'INSERT INTO users (id, email, name, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          userId,
          email,
          name,
          passwordHash,
          role,
          now
        );

        if (inviteId) {
          await tx.run('UPDATE invites SET used_by = ?, used_at = ? WHERE id = ?', userId, now, inviteId);
        }
      });

      await logAudit(db, userId, 'user.register', 'user', userId, { role, viaInvite: Boolean(inviteId) });

      const token = await issueSessionCookie(db, config, userId, request.headers['user-agent'] || '');
      reply.setCookie(SESSION_COOKIE_NAME, token, {
        path: '/',
        httpOnly: true,
        sameSite: 'lax',
        secure: config.isProd,
        maxAge: SESSION_TTL_MS / 1000,
      });

      return reply.code(201).send({
        user: { id: userId, email, name, role, totpEnabled: false },
      });
    }
  );

  app.post(
    '/api/auth/login',
    { config: { rateLimit: { max: 15, timeWindow: '15 minutes' } } },
    async (request, reply) => {
      const body = (request.body ?? {}) as { email?: string; password?: string };
      const email = normalizeEmail(body.email || '');
      const password = body.password || '';

      const user = await db.get<{
        id: string;
        email: string;
        name: string;
        password_hash: string;
        role: 'admin' | 'member';
        totp_enabled: number;
      }>(
        'SELECT id, email, name, password_hash, role, totp_enabled FROM users WHERE email = ?',
        email
      );

      if (!user || !(await verifyPassword(password, user.password_hash))) {
        return reply.code(401).send({ error: 'Invalid email or password' });
      }

      if (user.totp_enabled === 1) {
        const mfaToken = generateRandomToken(24);
        const mfaHash = hashToken(mfaToken, config.sessionSecret);
        const now = Date.now();
        await db.run('DELETE FROM mfa_challenges WHERE expires_at <= ?', now);
        await db.run(
          'INSERT INTO mfa_challenges (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)',
          mfaHash,
          user.id,
          now + MFA_CHALLENGE_TTL_MS,
          now
        );

        return {
          mfaRequired: true,
          mfaToken,
        };
      }

      const token = await issueSessionCookie(db, config, user.id, request.headers['user-agent'] || '');
      await logAudit(db, user.id, 'user.login', 'user', user.id, {});

      reply.setCookie(SESSION_COOKIE_NAME, token, {
        path: '/',
        httpOnly: true,
        sameSite: 'lax',
        secure: config.isProd,
        maxAge: SESSION_TTL_MS / 1000,
      });

      return {
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
          totpEnabled: false,
        },
      };
    }
  );

  app.post(
    '/api/auth/login/mfa',
    { config: { rateLimit: { max: 15, timeWindow: '15 minutes' } } },
    async (request, reply) => {
      const body = (request.body ?? {}) as { mfaToken?: string; code?: string };
      const mfaToken = (body.mfaToken || '').trim();
      const code = (body.code || '').trim();

      if (!mfaToken || !code) {
        return reply.code(400).send({ error: 'MFA token and verification code are required' });
      }

      const mfaHash = hashToken(mfaToken, config.sessionSecret);
      const challenge = await db.get<{ token_hash: string; user_id: string; expires_at: number }>(
        'SELECT token_hash, user_id, expires_at FROM mfa_challenges WHERE token_hash = ?',
        mfaHash
      );

      if (!challenge || challenge.expires_at <= Date.now()) {
        if (challenge) {
          await db.run('DELETE FROM mfa_challenges WHERE token_hash = ?', mfaHash);
        }
        return reply.code(401).send({ error: 'MFA challenge expired; sign in again' });
      }

      const user = await db.get<{
        id: string;
        email: string;
        name: string;
        role: 'admin' | 'member';
        totp_secret_enc: string | null;
        totp_enabled: number;
        recovery_codes_json: string;
      }>(
        'SELECT id, email, name, role, totp_secret_enc, totp_enabled, recovery_codes_json FROM users WHERE id = ?',
        challenge.user_id
      );

      if (!user || !user.totp_enabled || !user.totp_secret_enc) {
        return reply.code(401).send({ error: '2FA is not active for this user' });
      }

      const secret = decryptSmallSecret(config.masterKey, user.totp_secret_enc);
      let verified = verifyTotpCode(secret, code);
      let usedRecovery = false;

      if (!verified) {
        const storedHashes = JSON.parse(user.recovery_codes_json || '[]') as string[];
        const candidateHash = hashRecoveryCode(code, config.sessionSecret);
        const matchIdx = storedHashes.indexOf(candidateHash);
        if (matchIdx >= 0) {
          verified = true;
          usedRecovery = true;
          storedHashes.splice(matchIdx, 1);
          await db.run(
            'UPDATE users SET recovery_codes_json = ? WHERE id = ?',
            JSON.stringify(storedHashes),
            user.id
          );
        }
      }

      if (!verified) {
        return reply.code(401).send({ error: 'Invalid 2FA authenticator or recovery code' });
      }

      await db.run('DELETE FROM mfa_challenges WHERE token_hash = ?', mfaHash);
      const token = await issueSessionCookie(db, config, user.id, request.headers['user-agent'] || '');
      await logAudit(db, user.id, 'user.login_mfa', 'user', user.id, { usedRecovery });

      reply.setCookie(SESSION_COOKIE_NAME, token, {
        path: '/',
        httpOnly: true,
        sameSite: 'lax',
        secure: config.isProd,
        maxAge: SESSION_TTL_MS / 1000,
      });

      return {
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
          totpEnabled: true,
        },
      };
    }
  );

  app.post('/api/auth/2fa/setup', { preHandler: requireAuth }, async (request) => {
    const user = request.authUser!;
    const secret = generateTotpSecret();
    return {
      secret,
      otpauthUri: buildOtpAuthUri(user.email, secret),
    };
  });

  app.post('/api/auth/2fa/enable', { preHandler: requireAuth }, async (request, reply) => {
    const user = request.authUser!;
    const body = (request.body ?? {}) as { secret?: string; code?: string };
    const secret = (body.secret || '').trim().toUpperCase();
    const code = (body.code || '').trim();

    if (!secret || !code) {
      return reply.code(400).send({ error: 'Secret and 6-digit code are required' });
    }
    if (!verifyTotpCode(secret, code)) {
      return reply.code(400).send({ error: 'Invalid authenticator code; check device time and try again' });
    }

    const encryptedSecret = encryptSmallSecret(config.masterKey, secret);
    const recoveryCodes = generateRecoveryCodes(8);
    const hashedCodes = recoveryCodes.map((c) => hashRecoveryCode(c, config.sessionSecret));

    await db.run(
      'UPDATE users SET totp_secret_enc = ?, totp_enabled = 1, recovery_codes_json = ? WHERE id = ?',
      encryptedSecret,
      JSON.stringify(hashedCodes),
      user.id
    );

    await logAudit(db, user.id, 'user.2fa_enable', 'user', user.id, {});

    return {
      ok: true,
      recoveryCodes,
    };
  });

  app.post('/api/auth/2fa/disable', { preHandler: requireAuth }, async (request, reply) => {
    const user = request.authUser!;
    const body = (request.body ?? {}) as { password?: string };

    const row = await db.get<{ password_hash: string }>(
      'SELECT password_hash FROM users WHERE id = ?',
      user.id
    );

    if (!row || !(await verifyPassword(body.password || '', row.password_hash))) {
      return reply.code(401).send({ error: 'Current password is incorrect' });
    }

    await db.run(
      "UPDATE users SET totp_secret_enc = NULL, totp_enabled = 0, recovery_codes_json = '[]' WHERE id = ?",
      user.id
    );

    await logAudit(db, user.id, 'user.2fa_disable', 'user', user.id, {});
    return { ok: true };
  });

  app.get('/api/auth/sessions', { preHandler: requireAuth }, async (request) => {
    const user = request.authUser!;
    const rows = await db.all<{
      token_hash: string;
      user_agent: string;
      expires_at: number;
      created_at: number;
    }>(
      'SELECT token_hash, user_agent, expires_at, created_at FROM sessions WHERE user_id = ? ORDER BY created_at DESC',
      user.id
    );

    return {
      sessions: rows.map((r) => ({
        id: r.token_hash.slice(0, 12),
        userAgent: r.user_agent || 'Unknown browser',
        expiresAt: r.expires_at,
        createdAt: r.created_at,
        isCurrent: r.token_hash === request.sessionTokenHash,
      })),
    };
  });

  app.delete('/api/auth/sessions/others', { preHandler: requireAuth }, async (request) => {
    const user = request.authUser!;
    if (request.sessionTokenHash) {
      await db.run(
        'DELETE FROM sessions WHERE user_id = ? AND token_hash != ?',
        user.id,
        request.sessionTokenHash
      );
    }
    await logAudit(db, user.id, 'user.revoke_other_sessions', 'user', user.id, {});
    return { ok: true };
  });

  app.delete('/api/auth/sessions', { preHandler: requireAuth }, async (request, reply) => {
    const user = request.authUser!;
    await db.run('DELETE FROM sessions WHERE user_id = ?', user.id);
    await logAudit(db, user.id, 'user.revoke_all_sessions', 'user', user.id, {});
    reply.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
    return { ok: true };
  });

  app.post('/api/auth/logout', async (request, reply) => {
    if (request.sessionTokenHash) {
      await db.run('DELETE FROM sessions WHERE token_hash = ?', request.sessionTokenHash);
      if (request.authUser) {
        await logAudit(db, request.authUser.id, 'user.logout', 'user', request.authUser.id, {});
      }
    }
    reply.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
    return { ok: true };
  });

  app.get('/api/users', { preHandler: requireAuth }, async (request) => {
    const users = await db.all(
      'SELECT id, email, name, role, created_at FROM users WHERE id != ? ORDER BY name ASC',
      request.authUser!.id
    );
    return { users };
  });

  app.post('/api/invites', { preHandler: requireAdmin }, async (request, reply) => {
    const body = (request.body ?? {}) as { email?: string; ttlHours?: number };
    const inviteEmail = body.email?.trim() ? normalizeEmail(body.email) : null;
    if (inviteEmail && !isValidEmail(inviteEmail)) {
      return reply.code(400).send({ error: 'Invalid invite email format' });
    }

    const ttlHours = Math.max(1, Math.min(Number(body.ttlHours) || 72, 24 * 30));
    const rawCode = generateRandomToken(18);
    const codeHash = hashToken(rawCode, config.sessionSecret);
    const inviteId = crypto.randomUUID();
    const now = Date.now();
    const expiresAt = now + ttlHours * 60 * 60 * 1000;

    await db.run(
      'INSERT INTO invites (id, code_hash, email, created_by, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      inviteId,
      codeHash,
      inviteEmail,
      request.authUser!.id,
      expiresAt,
      now
    );

    await logAudit(db, request.authUser!.id, 'invite.create', 'invite', inviteId, { email: inviteEmail });

    return reply.code(201).send({
      id: inviteId,
      inviteCode: rawCode,
      email: inviteEmail,
      expiresAt,
    });
  });

  app.get('/api/invites', { preHandler: requireAdmin }, async () => {
    const rows = await db.all(
      `SELECT i.id, i.email, i.expires_at, i.used_at, i.created_at, u.email AS used_by_email
       FROM invites i
       LEFT JOIN users u ON u.id = i.used_by
       ORDER BY i.created_at DESC
       LIMIT 50`
    );
    return { invites: rows };
  });
}
