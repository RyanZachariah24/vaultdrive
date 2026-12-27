import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { DbQueryRunner, VaultDatabase } from '../db/schema.js';
import type { AppConfig } from '../config.js';
import type { CommittedBlob, StorageDriver, StreamingUploadHandle } from '../storage/storage.js';
import { shouldAttemptZstdCompression } from '../storage/cryptoStorage.js';
import { requireAuth } from '../auth/middleware.js';
import { canPerform, getFilePermission, getFolderPermission, logAudit } from '../auth/permissions.js';
import { parseRelativePathSegments, resolveSafeMime, sanitizeSegment } from '../utils/security.js';
import { scanFileWithClamAv } from '../utils/scanner.js';

async function ensureFolderPath(
  tx: DbQueryRunner,
  ownerId: string,
  rootParentId: string | null,
  segments: string[]
): Promise<string | null> {
  let currentParent = rootParentId;
  const now = Date.now();

  for (const segment of segments) {
    const existing = currentParent
      ? await tx.get<{ id: string }>(
          'SELECT id FROM folders WHERE parent_id = ? AND name = ? LIMIT 1',
          currentParent,
          segment
        )
      : await tx.get<{ id: string }>(
          'SELECT id FROM folders WHERE parent_id IS NULL AND owner_id = ? AND name = ? LIMIT 1',
          ownerId,
          segment
        );

    if (existing) {
      currentParent = existing.id;
    } else {
      const folderId = crypto.randomUUID();
      await tx.run(
        'INSERT INTO folders (id, owner_id, parent_id, name, created_at) VALUES (?, ?, ?, ?, ?)',
        folderId,
        ownerId,
        currentParent,
        segment,
        now
      );
      currentParent = folderId;
    }
  }

  return currentParent;
}

export async function sweepExpiredUploads(
  db: VaultDatabase,
  tmpDir: string,
  storage?: StorageDriver
): Promise<void> {
  const now = Date.now();
  const expired = await db.all<{ id: string; temp_path: string; s3_upload_id: string | null; s3_key: string | null }>(
    "SELECT id, temp_path, s3_upload_id, s3_key FROM upload_sessions WHERE status = 'open' AND expires_at <= ?",
    now
  );

  for (const row of expired) {
    if (row.s3_upload_id && row.s3_key && storage?.abortDirectMultipart) {
      await storage.abortDirectMultipart(row.s3_key, row.s3_upload_id).catch(() => undefined);
    }
    if (row.temp_path) {
      await fsPromises.unlink(row.temp_path).catch(() => undefined);
    }
    await db.run("UPDATE upload_sessions SET status = 'aborted' WHERE id = ?", row.id);
  }

  try {
    const entries = await fsPromises.readdir(tmpDir);
    for (const entry of entries) {
      const fullPath = path.join(tmpDir, entry);
      const stat = await fsPromises.stat(fullPath).catch(() => null);
      if (stat && now - stat.mtimeMs > 24 * 60 * 60 * 1000) {
        await fsPromises.unlink(fullPath).catch(() => undefined);
      }
    }
  } catch {
    // ignore missing tmpDir
  }
}

export function registerUploadRoutes(
  app: FastifyInstance,
  db: VaultDatabase,
  config: AppConfig,
  storage: StorageDriver
): void {
  const tmpDir = path.join(config.dataDir, 'tmp');
  fs.mkdirSync(tmpDir, { recursive: true });

  const streamingHandles = new Map<string, StreamingUploadHandle>();

  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_req, body, done) => {
    done(null, body);
  });

  app.post('/api/uploads/init', { preHandler: requireAuth }, async (request, reply) => {
    const user = request.authUser!;
    const body = (request.body ?? {}) as {
      filename?: string;
      relativePath?: string;
      declaredMime?: string;
      totalBytes?: number;
      targetFolderId?: string | null;
      targetFileId?: string | null;
      note?: string;
      sourceKind?: 'upload' | 'in_site_edit' | 'browser_upload';
    };

    const filename = sanitizeSegment(body.filename || '');
    if (!filename) {
      return reply.code(400).send({ error: 'Valid filename is required' });
    }

    const segments = parseRelativePathSegments(body.relativePath || '');
    if (segments === null) {
      return reply.code(400).send({ error: 'Invalid relative folder path' });
    }

    const totalBytes = Number(body.totalBytes);
    if (!Number.isInteger(totalBytes) || totalBytes < 0) {
      return reply.code(400).send({ error: 'Valid totalBytes is required' });
    }

    if (config.vaultQuotaBytes !== undefined) {
      const usedRow = await db.get<{ used: number }>(
        'SELECT CAST(COALESCE(SUM(CASE WHEN stored_bytes > 0 THEN stored_bytes ELSE size_bytes END), 0) AS BIGINT) AS used FROM blobs WHERE ref_count > 0'
      );
      const used = usedRow?.used ?? 0;
      if (used + totalBytes > config.vaultQuotaBytes) {
        return reply.code(507).send({
          error: `Vault storage limit reached (${used} / ${config.vaultQuotaBytes} bytes used)`,
        });
      }
    }

    if (config.storageDriver === 'local' && totalBytes > 0) {
      try {
        const statfs = fs.statfsSync(tmpDir);
        const freeBytes = Number(statfs.bavail) * Number(statfs.bsize);
        if (totalBytes > freeBytes) {
          return reply.code(507).send({
            error: `Insufficient free disk space on server (${freeBytes} bytes free, need ${totalBytes})`,
          });
        }
      } catch {
        // ignore if statfs unsupported
      }
    }

    const sourceKind =
      body.sourceKind === 'in_site_edit' || body.sourceKind === 'browser_upload'
        ? body.sourceKind
        : 'upload';

    const targetFileId = body.targetFileId || null;
    let targetFolderId = body.targetFolderId || null;

    if (targetFileId) {
      const perm = await getFilePermission(db, user.id, targetFileId);
      const requiredPerm = sourceKind === 'upload' ? 'edit' : 'annotate';
      if (!canPerform(perm, requiredPerm)) {
        return reply.code(403).send({ error: 'Insufficient permission to update this file' });
      }
      targetFolderId = null;
    } else if (targetFolderId) {
      const perm = await getFolderPermission(db, user.id, targetFolderId);
      if (!canPerform(perm, 'edit')) {
        return reply.code(403).send({ error: 'Insufficient permission to upload into this folder' });
      }
    }

    const uploadId = crypto.randomUUID();
    const declaredMime = (body.declaredMime || 'application/octet-stream').slice(0, 128);

    const directPresigned = Boolean(
      storage.supportsDirectPresigned() &&
        storage.initDirectMultipart &&
        storage.signDirectUploadPart &&
        storage.finalizeDirectMultipart &&
        !config.clamav.host &&
        totalBytes > 0
    );

    let useZeroDiskS3 = false;
    if (!directPresigned && storage.supportsZeroDiskStreaming() && storage.startZeroDiskUpload && !config.clamav.host) {
      const compressible =
        config.compressionEnabled && shouldAttemptZstdCompression(filename, declaredMime, totalBytes);
      let lowLocalDisk = false;
      try {
        const statfs = fs.statfsSync(tmpDir);
        const freeBytes = Number(statfs.bavail) * Number(statfs.bsize);
        lowLocalDisk = freeBytes < totalBytes * 1.5 + 64 * 1024 * 1024;
      } catch {
        lowLocalDisk = false;
      }
      if (!compressible || totalBytes > 64 * 1024 * 1024 || lowLocalDisk) {
        useZeroDiskS3 = true;
      }
    }

    let tempPath = '';
    let s3UploadId: string | null = null;
    let s3Key: string | null = null;

    if (directPresigned && storage.initDirectMultipart) {
      const mp = await storage.initDirectMultipart(`staging/${uploadId}`, declaredMime);
      s3UploadId = mp.uploadId;
      s3Key = mp.key;
    } else if (useZeroDiskS3 && storage.startZeroDiskUpload) {
      const handle = await storage.startZeroDiskUpload(uploadId, totalBytes);
      streamingHandles.set(uploadId, handle);
    } else {
      tempPath = path.join(tmpDir, `${uploadId}.part`);
      await fsPromises.writeFile(tempPath, Buffer.alloc(0));
    }

    const now = Date.now();
    const expiresAt = now + 24 * 60 * 60 * 1000;

    await db.run(
      `INSERT INTO upload_sessions (
        id, user_id, target_folder_id, target_file_id, relative_path, filename,
        declared_mime, total_bytes, received_bytes, chunk_count, temp_path,
        note, source_kind, s3_upload_id, s3_key, status, expires_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, 'open', ?, ?)`,
      uploadId,
      user.id,
      targetFolderId,
      targetFileId,
      segments.join('/'),
      filename,
      declaredMime,
      totalBytes,
      tempPath,
      (body.note || '').slice(0, 500),
      sourceKind,
      s3UploadId,
      s3Key,
      expiresAt,
      now
    );

    return reply.code(201).send({
      uploadId,
      maxChunkBytes: directPresigned
        ? Math.max(5 * 1024 * 1024, config.maxChunkBytes)
        : config.maxChunkBytes,
      directPresigned,
      zeroDiskStreaming: useZeroDiskS3,
    });
  });

  app.get('/api/uploads/:id/sign-part', { preHandler: requireAuth }, async (request, reply) => {
    const user = request.authUser!;
    const { id } = request.params as { id: string };
    const { partNumber: rawPart } = request.query as { partNumber?: string };
    const partNumber = Number(rawPart);

    if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10_000) {
      return reply.code(400).send({ error: 'Valid partNumber (1..10000) is required' });
    }

    const session = await db.get<{
      s3_upload_id: string | null;
      s3_key: string | null;
      status: string;
      expires_at: number;
    }>('SELECT s3_upload_id, s3_key, status, expires_at FROM upload_sessions WHERE id = ? AND user_id = ?', id, user.id);

    if (!session || session.status !== 'open') {
      return reply.code(404).send({ error: 'Upload session not found or already closed' });
    }
    if (session.expires_at <= Date.now()) {
      return reply.code(410).send({ error: 'Upload session expired' });
    }
    if (!session.s3_upload_id || !session.s3_key || !storage.signDirectUploadPart) {
      return reply.code(400).send({ error: 'Session is not configured for direct presigned S3 upload' });
    }

    const url = await storage.signDirectUploadPart(session.s3_key, session.s3_upload_id, partNumber);
    return { partNumber, url };
  });

  app.post(
    '/api/uploads/:id/chunk',
    {
      preHandler: requireAuth,
      bodyLimit: config.maxChunkBytes + 64 * 1024,
    },
    async (request, reply) => {
      const user = request.authUser!;
      const { id } = request.params as { id: string };

      const session = await db.get<{
        id: string;
        total_bytes: number;
        received_bytes: number;
        chunk_count: number;
        temp_path: string;
        status: string;
        expires_at: number;
      }>('SELECT * FROM upload_sessions WHERE id = ? AND user_id = ?', id, user.id);

      if (!session || session.status !== 'open') {
        return reply.code(404).send({ error: 'Upload session not found or already closed' });
      }
      if (session.expires_at <= Date.now()) {
        return reply.code(410).send({ error: 'Upload session expired' });
      }

      const chunk = request.body as Buffer;
      if (!Buffer.isBuffer(chunk)) {
        return reply.code(400).send({ error: 'Expected application/octet-stream binary chunk' });
      }
      if (chunk.length > config.maxChunkBytes) {
        return reply.code(413).send({ error: 'Chunk exceeds maxChunkBytes' });
      }

      const expectedOffsetHeader = request.headers['x-chunk-offset'];
      if (expectedOffsetHeader !== undefined) {
        const expectedOffset = Number(expectedOffsetHeader);
        if (expectedOffset !== session.received_bytes) {
          return reply.code(409).send({
            error: 'Chunk offset mismatch',
            expectedOffset: session.received_bytes,
          });
        }
      }

      if (session.received_bytes + chunk.length > session.total_bytes) {
        return reply.code(400).send({ error: 'Uploaded chunks exceed declared totalBytes' });
      }

      const streamHandle = streamingHandles.get(session.id);
      if (streamHandle) {
        await streamHandle.pushChunk(chunk);
      } else if (session.temp_path) {
        await fsPromises.appendFile(session.temp_path, chunk);
      } else {
        return reply.code(410).send({ error: 'Upload stream interrupted; please retry upload' });
      }

      const nextReceived = session.received_bytes + chunk.length;
      const nextChunkCount = session.chunk_count + 1;

      await db.run(
        'UPDATE upload_sessions SET received_bytes = ?, chunk_count = ? WHERE id = ?',
        nextReceived,
        nextChunkCount,
        session.id
      );

      return {
        receivedBytes: nextReceived,
        totalBytes: session.total_bytes,
        chunkCount: nextChunkCount,
      };
    }
  );

  app.post('/api/uploads/:id/complete', { preHandler: requireAuth }, async (request, reply) => {
    const user = request.authUser!;
    const { id } = request.params as { id: string };

    const session = await db.get<{
      id: string;
      user_id: string;
      target_folder_id: string | null;
      target_file_id: string | null;
      relative_path: string;
      filename: string;
      declared_mime: string;
      total_bytes: number;
      received_bytes: number;
      temp_path: string;
      note: string;
      source_kind: 'upload' | 'in_site_edit' | 'browser_upload';
      s3_upload_id: string | null;
      s3_key: string | null;
      status: string;
    }>('SELECT * FROM upload_sessions WHERE id = ? AND user_id = ?', id, user.id);

    if (!session || session.status !== 'open') {
      return reply.code(404).send({ error: 'Upload session not found or already completed' });
    }

    let committed: CommittedBlob;

    if (session.s3_upload_id && session.s3_key && storage.finalizeDirectMultipart) {
      const body = (request.body ?? {}) as {
        parts?: Array<{ PartNumber?: unknown; ETag?: unknown }>;
      };
      const rawParts = Array.isArray(body.parts) ? body.parts : [];
      const validParts = rawParts
        .filter(
          (p): p is { PartNumber: number; ETag: string } =>
            Number.isInteger(p.PartNumber) &&
            Number(p.PartNumber) >= 1 &&
            typeof p.ETag === 'string' &&
            p.ETag.trim().length > 0
        )
        .map((p) => ({ PartNumber: p.PartNumber, ETag: p.ETag.trim() }));

      if (validParts.length === 0) {
        return reply.code(400).send({ error: 'Valid S3 multipart parts array is required' });
      }

      try {
        committed = await storage.finalizeDirectMultipart(
          session.s3_key,
          session.s3_upload_id,
          validParts,
          session.total_bytes
        );
      } catch (err) {
        await db.run("UPDATE upload_sessions SET status = 'aborted' WHERE id = ?", session.id);
        return reply.code(400).send({
          error: err instanceof Error ? err.message : 'Direct S3 multipart verification failed',
        });
      }
    } else {
      if (session.received_bytes !== session.total_bytes) {
        return reply.code(400).send({
          error: `Incomplete upload: received ${session.received_bytes} of ${session.total_bytes} bytes`,
        });
      }

      if (session.temp_path && config.clamav.host) {
        const scan = await scanFileWithClamAv(
          session.temp_path,
          config.clamav.host,
          config.clamav.port
        );
        if (!scan.clean) {
          await fsPromises.unlink(session.temp_path).catch(() => undefined);
          await db.run("UPDATE upload_sessions SET status = 'aborted' WHERE id = ?", session.id);
          await logAudit(db, user.id, 'security.malware_blocked', 'upload', session.id, {
            filename: session.filename,
            threat: scan.threat,
          });
          return reply.code(422).send({
            error: `Upload rejected by malware scanner (${scan.threat || 'infected'})`,
          });
        }
      }

      const streamHandle = streamingHandles.get(session.id);
      if (streamHandle) {
        streamingHandles.delete(session.id);
        committed = await streamHandle.complete(session.filename, session.declared_mime);
      } else {
        committed = await storage.commitTempFile(
          session.temp_path,
          session.filename,
          session.declared_mime
        );
      }
    }

    const { effectiveMime, detectedMime } = resolveSafeMime(
      session.filename,
      committed.detectedMime,
      session.declared_mime
    );

    const now = Date.now();
    let resultFileId = '';
    let resultVersionId = '';
    let versionNumber = 1;
    let resolvedFolderId: string | null = session.target_folder_id;

    await db.transaction(async (tx) => {
      await tx.run(
        `INSERT INTO blobs (
          sha256, storage_driver, storage_key, size_bytes, stored_bytes,
          encoding, encrypted, salt_hex, mirrored, ref_count, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
         ON CONFLICT(sha256) DO UPDATE SET
           ref_count = blobs.ref_count + 1,
           mirrored = CASE WHEN blobs.mirrored = 1 OR excluded.mirrored = 1 THEN 1 ELSE 0 END`,
        committed.sha256,
        storage.driverName,
        committed.storageKey,
        committed.sizeBytes,
        committed.storedBytes,
        committed.encoding,
        committed.encrypted ? 1 : 0,
        committed.saltHex,
        committed.mirrored ? 1 : 0,
        now
      );

      if (session.target_file_id) {
        const existingFile = await tx.get<{ id: string; folder_id: string | null }>(
          'SELECT id, folder_id FROM files WHERE id = ?',
          session.target_file_id
        );
        if (!existingFile) {
          throw new Error('Target file no longer exists');
        }
        resultFileId = existingFile.id;
        resolvedFolderId = existingFile.folder_id;
      } else {
        const segments = session.relative_path ? session.relative_path.split('/') : [];
        let folderOwnerId = user.id;
        if (session.target_folder_id) {
          const folderRow = await tx.get<{ owner_id: string }>(
            'SELECT owner_id FROM folders WHERE id = ?',
            session.target_folder_id
          );
          if (folderRow) {
            folderOwnerId = folderRow.owner_id;
          }
        }
        resolvedFolderId = await ensureFolderPath(
          tx,
          folderOwnerId,
          session.target_folder_id,
          segments
        );

        const existingNamedFile = resolvedFolderId
          ? await tx.get<{ id: string }>(
              'SELECT id FROM files WHERE folder_id = ? AND name = ? LIMIT 1',
              resolvedFolderId,
              session.filename
            )
          : await tx.get<{ id: string }>(
              'SELECT id FROM files WHERE folder_id IS NULL AND owner_id = ? AND name = ? LIMIT 1',
              user.id,
              session.filename
            );

        if (existingNamedFile) {
          resultFileId = existingNamedFile.id;
        } else {
          resultFileId = crypto.randomUUID();
          await tx.run(
            'INSERT INTO files (id, owner_id, folder_id, name, current_version_id, created_at, updated_at) VALUES (?, ?, ?, ?, NULL, ?, ?)',
            resultFileId,
            folderOwnerId,
            resolvedFolderId,
            session.filename,
            now,
            now
          );
        }
      }

      const maxRow = await tx.get<{ max_ver: number }>(
        'SELECT COALESCE(MAX(version_number), 0) AS max_ver FROM file_versions WHERE file_id = ?',
        resultFileId
      );
      versionNumber = (maxRow?.max_ver ?? 0) + 1;
      resultVersionId = crypto.randomUUID();

      await tx.run(
        `INSERT INTO file_versions (
          id, file_id, version_number, blob_hash, size_bytes, declared_mime, detected_mime,
          uploaded_by, note, source_kind, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        resultVersionId,
        resultFileId,
        versionNumber,
        committed.sha256,
        committed.sizeBytes,
        effectiveMime,
        detectedMime,
        user.id,
        session.note,
        session.source_kind,
        now
      );

      await tx.run(
        'UPDATE files SET current_version_id = ?, updated_at = ? WHERE id = ?',
        resultVersionId,
        now,
        resultFileId
      );

      await tx.run("UPDATE upload_sessions SET status = 'completed' WHERE id = ?", session.id);
    });

    await logAudit(
      db,
      user.id,
      versionNumber === 1 ? 'file.upload' : 'file.version_create',
      'file',
      resultFileId,
      {
        versionNumber,
        sourceKind: session.source_kind,
        sha256: committed.sha256,
        sizeBytes: committed.sizeBytes,
        storedBytes: committed.storedBytes,
        encoding: committed.encoding,
        encrypted: committed.encrypted,
      }
    );

    return reply.code(201).send({
      fileId: resultFileId,
      versionId: resultVersionId,
      versionNumber,
      folderId: resolvedFolderId,
      sha256: committed.sha256,
      sizeBytes: committed.sizeBytes,
      storedBytes: committed.storedBytes,
      encoding: committed.encoding,
      encrypted: committed.encrypted,
      mimeType: effectiveMime,
    });
  });

  app.delete('/api/uploads/:id', { preHandler: requireAuth }, async (request, reply) => {
    const user = request.authUser!;
    const { id } = request.params as { id: string };
    const session = await db.get<{
      id: string;
      temp_path: string;
      s3_upload_id: string | null;
      s3_key: string | null;
      status: string;
    }>('SELECT id, temp_path, s3_upload_id, s3_key, status FROM upload_sessions WHERE id = ? AND user_id = ?', id, user.id);

    if (!session) {
      return reply.code(404).send({ error: 'Upload session not found' });
    }

    if (session.status === 'open') {
      const streamHandle = streamingHandles.get(id);
      if (streamHandle) {
        streamingHandles.delete(id);
        await streamHandle.abort().catch(() => undefined);
      }
      if (session.s3_upload_id && session.s3_key && storage.abortDirectMultipart) {
        await storage.abortDirectMultipart(session.s3_key, session.s3_upload_id).catch(() => undefined);
      }
      if (session.temp_path) {
        await fsPromises.unlink(session.temp_path).catch(() => undefined);
      }
      await db.run("UPDATE upload_sessions SET status = 'aborted' WHERE id = ?", id);
    }

    return { ok: true };
  });
}
