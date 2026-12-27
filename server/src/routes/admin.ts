import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { VaultDatabase } from '../db/schema.js';
import type { AppConfig } from '../config.js';
import type { BlobRecordMeta, StorageDriver } from '../storage/storage.js';
import { requireAdmin } from '../auth/middleware.js';
import { logAudit } from '../auth/permissions.js';

export function registerAdminRoutes(
  app: FastifyInstance,
  db: VaultDatabase,
  config: AppConfig,
  storage: StorageDriver
): void {
  app.get('/api/admin/health', { preHandler: requireAdmin }, async () => {
    let diskFreeBytes: number | null = null;
    let diskTotalBytes: number | null = null;
    if (config.storageDriver === 'local') {
      try {
        const stat = fs.statfsSync(config.dataDir);
        diskFreeBytes = Number(stat.bavail) * Number(stat.bsize);
        diskTotalBytes = Number(stat.blocks) * Number(stat.bsize);
      } catch {
        // ignore on unsupported platforms
      }
    }

    const blobTotals = await db.get(
      `SELECT
         COUNT(*) AS unique_blobs,
         CAST(COALESCE(SUM(size_bytes), 0) AS BIGINT) AS raw_bytes,
         CAST(COALESCE(SUM(CASE WHEN stored_bytes > 0 THEN stored_bytes ELSE size_bytes END), 0) AS BIGINT) AS stored_bytes,
         CAST(COALESCE(SUM(CASE WHEN encrypted = 1 THEN 1 ELSE 0 END), 0) AS BIGINT) AS encrypted_blobs,
         CAST(COALESCE(SUM(CASE WHEN encoding = 'zstd' THEN 1 ELSE 0 END), 0) AS BIGINT) AS compressed_blobs,
         CAST(COALESCE(SUM(CASE WHEN mirrored = 1 THEN 1 ELSE 0 END), 0) AS BIGINT) AS mirrored_blobs
       FROM blobs
       WHERE ref_count > 0`
    );

    const openUploadsRow = await db.get<{ count: number }>(
      "SELECT COUNT(*) AS count FROM upload_sessions WHERE status = 'open'"
    );

    const securityEvents = await db.all(
      `SELECT a.id, a.action, a.resource_type, a.resource_id, a.details_json, a.created_at, u.email AS actor_email
       FROM audit_logs a
       LEFT JOIN users u ON u.id = a.actor_id
       ORDER BY a.created_at DESC
       LIMIT 25`
    );

    return {
      storageDriver: storage.driverName,
      databaseDriver: db.driver,
      hasMirror: storage.hasMirror,
      encryptionEnabled: config.encryptionEnabled,
      compressionEnabled: config.compressionEnabled,
      masterKeyFingerprint: config.masterKeyFingerprint,
      clamavEnabled: Boolean(config.clamav.host),
      s3Bucket: config.s3.bucket || null,
      mirrorTarget: config.mirror.s3?.bucket || config.mirror.localDir || null,
      diskFreeBytes,
      diskTotalBytes,
      openUploads: openUploadsRow?.count ?? 0,
      blobTotals,
      securityEvents,
    };
  });

  app.post('/api/admin/verify-integrity', { preHandler: requireAdmin }, async (request) => {
    const blobs = await db.all<BlobRecordMeta>(
      `SELECT sha256, storage_driver, storage_key, size_bytes, stored_bytes,
              encoding, encrypted, salt_hex, mirrored
       FROM blobs
       WHERE ref_count > 0`
    );

    let healthy = 0;
    let repairedFromMirror = 0;
    let corrupted = 0;
    let missing = 0;
    const issues: Array<{ sha256: string; status: string; detail?: string }> = [];

    for (const blob of blobs) {
      const check = await storage.verifyBlobIntegrity(blob);
      if (check.status === 'healthy') {
        healthy += 1;
      } else if (check.status === 'repaired_from_mirror') {
        repairedFromMirror += 1;
        issues.push({ sha256: blob.sha256, status: check.status, detail: check.detail });
      } else if (check.status === 'corrupted') {
        corrupted += 1;
        issues.push({ sha256: blob.sha256, status: check.status, detail: check.detail });
      } else {
        missing += 1;
        issues.push({ sha256: blob.sha256, status: check.status, detail: check.detail });
      }
    }

    await logAudit(db, request.authUser!.id, 'admin.verify_integrity', 'vault', 'blobs', {
      checked: blobs.length,
      healthy,
      repairedFromMirror,
      corrupted,
      missing,
    });

    return {
      checked: blobs.length,
      healthy,
      repairedFromMirror,
      corrupted,
      missing,
      issues,
    };
  });

  app.get('/api/admin/backup-db', { preHandler: requireAdmin }, async (request, reply) => {
    const tmpDir = path.join(config.dataDir, 'tmp');
    const snapshot = await db.backupTo(tmpDir);

    await logAudit(db, request.authUser!.id, 'admin.backup_db', 'vault', db.driver, {});

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    reply.header('Content-Type', snapshot.contentType);
    reply.header(
      'Content-Disposition',
      `attachment; filename="vaultdrive-backup-${stamp}.${snapshot.filenameExt}"`
    );
    reply.header('Cache-Control', 'private, no-store');

    return reply.send(snapshot.bytes);
  });
}
