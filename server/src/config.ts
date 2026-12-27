import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

dotenv.config({ path: path.join(REPO_ROOT, '.env') });
dotenv.config();

export interface S3Settings {
  endpoint?: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
}

export interface AppConfig {
  port: number;
  host: string;
  nodeEnv: string;
  isProd: boolean;
  dataDir: string;
  databaseUrl?: string;
  sessionSecret: string;
  encryptionEnabled: boolean;
  compressionEnabled: boolean;
  masterKey: Buffer;
  masterKeyFingerprint: string;
  registrationMode: 'invite' | 'open';
  storageDriver: 'local' | 's3';
  s3DirectPresigned: boolean;
  maxChunkBytes: number;
  vaultQuotaBytes?: number;
  s3: S3Settings;
  mirror: {
    localDir?: string;
    s3?: S3Settings;
  };
  clamav: {
    host?: string;
    port: number;
  };
}

function resolveOrCreateSecretFile(dataDir: string, filename: string, envValue: string | undefined, byteLen: number): Buffer {
  const trimmed = envValue?.trim();
  if (trimmed && trimmed !== 'change-me-to-a-long-random-hex-secret') {
    if (/^[0-9a-fA-F]+$/.test(trimmed) && trimmed.length >= byteLen * 2) {
      return Buffer.from(trimmed.slice(0, byteLen * 2), 'hex');
    }
    if (trimmed.length >= 32) {
      return crypto.createHash('sha256').update(trimmed).digest().subarray(0, byteLen);
    }
  }

  const secretPath = path.join(dataDir, filename);
  if (fs.existsSync(secretPath)) {
    const hex = fs.readFileSync(secretPath, 'utf8').trim();
    if (/^[0-9a-fA-F]+$/.test(hex) && hex.length >= byteLen * 2) {
      return Buffer.from(hex.slice(0, byteLen * 2), 'hex');
    }
  }

  fs.mkdirSync(dataDir, { recursive: true });
  const generated = crypto.randomBytes(byteLen);
  fs.writeFileSync(secretPath, generated.toString('hex'), { mode: 0o600 });
  return generated;
}

function stripQuotes(value: string | undefined): string {
  const trimmed = value?.trim() ?? '';
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function normalizeDatabaseUrl(raw: string | undefined): string | undefined {
  let cleaned = raw?.trim() ?? '';
  if (!cleaned) return undefined;
  if (/^psql\s+/i.test(cleaned)) {
    cleaned = cleaned.replace(/^psql\s+/i, '').trim();
  }
  cleaned = stripQuotes(cleaned);
  return cleaned || undefined;
}

function normalizeS3Endpoint(raw: string | undefined): string | undefined {
  const cleaned = stripQuotes(raw);
  if (!cleaned) return undefined;
  return /^https?:\/\//i.test(cleaned) ? cleaned : `https://${cleaned}`;
}

function resolveS3Region(rawRegion: string | undefined, normalizedEndpoint: string | undefined): string {
  const explicit = stripQuotes(rawRegion);
  if (explicit && explicit.toLowerCase() !== 'auto') {
    return explicit;
  }
  if (normalizedEndpoint) {
    try {
      const host = new URL(normalizedEndpoint).hostname;
      const b2Match = /^s3\.([a-z0-9-]+)\.backblazeb2\.com$/i.exec(host);
      if (b2Match?.[1]) {
        return b2Match[1].toLowerCase();
      }
    } catch {
      // keep fallback region below
    }
  }
  return explicit || 'auto';
}

function buildS3Settings(params: {
  endpoint?: string;
  region?: string;
  bucket?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  forcePathStyle: boolean;
}): S3Settings {
  const endpoint = normalizeS3Endpoint(params.endpoint);
  return {
    endpoint,
    region: resolveS3Region(params.region, endpoint),
    bucket: stripQuotes(params.bucket),
    accessKeyId: stripQuotes(params.accessKeyId),
    secretAccessKey: stripQuotes(params.secretAccessKey),
    forcePathStyle: params.forcePathStyle,
  };
}

export function loadConfig(): AppConfig {
  const dataDir = path.resolve(process.env.DATA_DIR || path.join(REPO_ROOT, 'data'));
  fs.mkdirSync(dataDir, { recursive: true });

  const sessionSecret = resolveOrCreateSecretFile(
    dataDir,
    '.session-secret',
    process.env.SESSION_SECRET,
    48
  ).toString('hex');

  const masterKey = resolveOrCreateSecretFile(
    dataDir,
    '.master-key',
    process.env.VAULT_MASTER_KEY,
    32
  );
  const masterKeyFingerprint = crypto
    .createHash('sha256')
    .update(masterKey)
    .digest('hex')
    .slice(0, 12);

  const storageDriver = process.env.STORAGE_DRIVER === 's3' ? 's3' : 'local';
  const registrationMode = process.env.REGISTRATION_MODE === 'open' ? 'open' : 'invite';
  const nodeEnv = process.env.NODE_ENV || 'development';
  const maxChunkBytes = Math.max(
    1024 * 1024,
    Math.min(Number(process.env.MAX_CHUNK_BYTES) || 8 * 1024 * 1024, 64 * 1024 * 1024)
  );

  const mirrorBucket = stripQuotes(process.env.MIRROR_S3_BUCKET);
  const mirrorKeyId = stripQuotes(process.env.MIRROR_S3_ACCESS_KEY_ID);
  const mirrorSecret = stripQuotes(process.env.MIRROR_S3_SECRET_ACCESS_KEY);

  const rawQuota = Number(process.env.VAULT_QUOTA_BYTES);
  const vaultQuotaBytes = Number.isFinite(rawQuota) && rawQuota > 0 ? Math.floor(rawQuota) : undefined;

  const databaseUrl = normalizeDatabaseUrl(process.env.DATABASE_URL);
  const host =
    process.env.HOST?.trim() ||
    (nodeEnv === 'production' || Boolean(process.env.PORT) ? '0.0.0.0' : '127.0.0.1');

  return {
    port: Number(process.env.PORT) || 4000,
    host,
    nodeEnv,
    isProd: nodeEnv === 'production',
    dataDir,
    databaseUrl,
    sessionSecret,
    encryptionEnabled: process.env.ENCRYPTION_ENABLED !== 'false',
    compressionEnabled: process.env.COMPRESSION_ENABLED !== 'false',
    masterKey,
    masterKeyFingerprint,
    registrationMode,
    storageDriver,
    s3DirectPresigned: process.env.S3_DIRECT_PRESIGNED === 'true',
    maxChunkBytes,
    vaultQuotaBytes,
    s3: buildS3Settings({
      endpoint: process.env.S3_ENDPOINT,
      region: process.env.S3_REGION,
      bucket: process.env.S3_BUCKET,
      accessKeyId: process.env.S3_ACCESS_KEY_ID,
      secretAccessKey: process.env.S3_SECRET_ACCESS_KEY,
      forcePathStyle: process.env.S3_FORCE_PATH_STYLE !== 'false',
    }),
    mirror: {
      localDir: process.env.MIRROR_LOCAL_DIR?.trim()
        ? path.resolve(process.env.MIRROR_LOCAL_DIR.trim())
        : undefined,
      s3:
        mirrorBucket && mirrorKeyId && mirrorSecret
          ? buildS3Settings({
              endpoint: process.env.MIRROR_S3_ENDPOINT,
              region: process.env.MIRROR_S3_REGION,
              bucket: mirrorBucket,
              accessKeyId: mirrorKeyId,
              secretAccessKey: mirrorSecret,
              forcePathStyle: process.env.MIRROR_S3_FORCE_PATH_STYLE !== 'false',
            })
          : undefined,
    },
    clamav: {
      host: process.env.CLAMAV_HOST?.trim() || undefined,
      port: Number(process.env.CLAMAV_PORT) || 3310,
    },
  };
}
