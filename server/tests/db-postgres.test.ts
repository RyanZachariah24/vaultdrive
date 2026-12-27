import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type pg from 'pg';
import { PostgresVaultDatabase, toPgPlaceholders } from '../src/db/database.js';
import { buildApp } from '../src/index.js';
import { loadConfig, type AppConfig } from '../src/config.js';

test('toPgPlaceholders converts unquoted ? placeholders while ignoring quoted literals', () => {
  const sql =
    "SELECT * FROM files WHERE name = '?' AND owner_id = ? AND note != 'why?' AND folder_id = ?";
  assert.equal(
    toPgPlaceholders(sql),
    "SELECT * FROM files WHERE name = '?' AND owner_id = $1 AND note != 'why?' AND folder_id = $2"
  );
});

test('PostgresVaultDatabase translates queries, handles transactions/rollbacks, and exports JSON backup', async () => {
  const executed: Array<{ text: string; values: unknown[] }> = [];
  let inTx = false;
  let committed = false;
  let rolledBack = false;

  const mockClient = {
    async query(text: string, values: unknown[] = []) {
      executed.push({ text, values });
      if (text === 'BEGIN') inTx = true;
      if (text === 'COMMIT') committed = true;
      if (text === 'ROLLBACK') rolledBack = true;
      return { rows: [{ id: 'row-1' }] };
    },
    release() {},
  };

  const mockPool = {
    async query(text: string, values: unknown[] = []) {
      executed.push({ text, values });
      return { rows: [{ count: 3 }] };
    },
    async connect() {
      return mockClient;
    },
    async end() {},
  } as unknown as pg.Pool;

  const db = new PostgresVaultDatabase(mockPool);
  const countRow = await db.get<{ count: number }>('SELECT COUNT(*) AS count FROM users WHERE id != ?', 'u1');
  assert.equal(countRow?.count, 3);
  assert.equal(executed[0].text, 'SELECT COUNT(*) AS count FROM users WHERE id != $1');
  assert.deepEqual(executed[0].values, ['u1']);

  await db.transaction(async (tx) => {
    await tx.run('INSERT INTO folders (id) VALUES (?)', 'f1');
  });
  assert.equal(inTx, true);
  assert.equal(committed, true);

  await assert.rejects(
    db.transaction(async () => {
      throw new Error('force rollback');
    })
  );
  assert.equal(rolledBack, true);

  const backup = await db.backupTo();
  assert.equal(backup.filenameExt, 'json');
  const parsed = JSON.parse(backup.bytes.toString('utf8')) as { snapshot: Record<string, unknown[]> };
  assert.ok(Array.isArray(parsed.snapshot.users));
  assert.ok(Array.isArray(parsed.snapshot.files));
});

test('buildApp reports postgres driver in /api/health when PostgresVaultDatabase is provided', async (t) => {
  const mockPool = {
    async query() {
      return { rows: [{ count: 0 }] };
    },
    async connect() {
      return {
        async query() {
          return { rows: [] };
        },
        release() {},
      };
    },
    async end() {},
  } as unknown as pg.Pool;

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultdrive-pg-'));
  const pgDb = new PostgresVaultDatabase(mockPool);
  const config: AppConfig = {
    port: 0,
    host: '127.0.0.1',
    nodeEnv: 'test',
    isProd: false,
    dataDir: tempDir,
    databaseUrl: 'postgres://user:pass@localhost:5432/vaultdrive',
    sessionSecret: 'pg-test-session-secret-at-least-32-chars',
    encryptionEnabled: true,
    compressionEnabled: true,
    masterKey: Buffer.alloc(32, 7),
    masterKeyFingerprint: 'pgtest123456',
    registrationMode: 'invite',
    storageDriver: 'local',
    s3DirectPresigned: false,
    maxChunkBytes: 1024 * 1024,
    s3: {
      region: 'auto',
      bucket: '',
      accessKeyId: '',
      secretAccessKey: '',
      forcePathStyle: true,
    },
    mirror: {},
    clamav: { port: 3310 },
  };

  const { app } = await buildApp({ config, db: pgDb, enableStaticClient: false });
  t.after(async () => {
    await app.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const health = await app.inject({ method: 'GET', url: '/api/health' });
  assert.equal(health.statusCode, 200);
  assert.equal(health.json().db, 'postgres');

  const status = await app.inject({ method: 'GET', url: '/api/auth/status' });
  assert.equal(status.statusCode, 200);
  assert.equal(status.json().databaseDriver, 'postgres');
  assert.equal(status.json().needsBootstrapAdmin, true);
});

test('loadConfig normalizes Backblaze B2 endpoints, auto-infers S3 region, and cleans Neon DATABASE_URL', (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultdrive-cfg-'));
  const prevEnv = { ...process.env };
  t.after(() => {
    process.env = prevEnv;
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  process.env.DATA_DIR = tempDir;
  process.env.DATABASE_URL = "  psql 'postgresql://u:p@ep-test.aws.neon.tech/neondb?sslmode=require'  ";
  process.env.S3_ENDPOINT = 's3.us-east-005.backblazeb2.com';
  process.env.S3_REGION = 'auto';
  process.env.S3_BUCKET = ' "my-vaultdrive-bucket" ';
  process.env.SESSION_SECRET = 'a'.repeat(64);
  process.env.VAULT_MASTER_KEY = 'b'.repeat(64);

  const cfg = loadConfig();
  assert.equal(cfg.databaseUrl, 'postgresql://u:p@ep-test.aws.neon.tech/neondb?sslmode=require');
  assert.equal(cfg.s3.endpoint, 'https://s3.us-east-005.backblazeb2.com');
  assert.equal(cfg.s3.region, 'us-east-005');
  assert.equal(cfg.s3.bucket, 'my-vaultdrive-bucket');
});
