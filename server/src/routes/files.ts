import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { DbQueryRunner, VaultDatabase } from '../db/schema.js';
import type { AppConfig } from '../config.js';
import type { BlobRecordMeta, StorageDriver } from '../storage/storage.js';
import { requireAuth } from '../auth/middleware.js';
import {
  canPerform,
  getFilePermission,
  getFolderPermission,
  logAudit,
  type PermissionLevel,
} from '../auth/permissions.js';
import {
  encodeContentDispositionFilename,
  parseByteRange,
  resolveSafeMime,
  sanitizeSegment,
} from '../utils/security.js';

interface FileRowSummary {
  id: string;
  owner_id: string;
  owner_name: string;
  owner_email: string;
  folder_id: string | null;
  name: string;
  current_version_id: string;
  created_at: number;
  updated_at: number;
  version_number: number;
  size_bytes: number;
  declared_mime: string;
  detected_mime: string;
  blob_hash: string;
}

async function queryStorageStats(db: VaultDatabase, config: AppConfig) {
  const logicalRow = (await db.get<{ logical_bytes: number; total_versions: number }>(
    'SELECT CAST(COALESCE(SUM(size_bytes), 0) AS BIGINT) AS logical_bytes, COUNT(*) AS total_versions FROM file_versions'
  )) ?? { logical_bytes: 0, total_versions: 0 };

  const blobRow = (await db.get<{
    raw_unique_bytes: number;
    stored_bytes: number;
    unique_blobs: number;
    encrypted_blobs: number;
    compressed_blobs: number;
    mirrored_blobs: number;
  }>(
    `SELECT
       CAST(COALESCE(SUM(size_bytes), 0) AS BIGINT) AS raw_unique_bytes,
       CAST(COALESCE(SUM(CASE WHEN stored_bytes > 0 THEN stored_bytes ELSE size_bytes END), 0) AS BIGINT) AS stored_bytes,
       COUNT(*) AS unique_blobs,
       CAST(COALESCE(SUM(CASE WHEN encrypted = 1 THEN 1 ELSE 0 END), 0) AS BIGINT) AS encrypted_blobs,
       CAST(COALESCE(SUM(CASE WHEN encoding = 'zstd' THEN 1 ELSE 0 END), 0) AS BIGINT) AS compressed_blobs,
       CAST(COALESCE(SUM(CASE WHEN mirrored = 1 THEN 1 ELSE 0 END), 0) AS BIGINT) AS mirrored_blobs
     FROM blobs
     WHERE ref_count > 0`
  )) ?? {
    raw_unique_bytes: 0,
    stored_bytes: 0,
    unique_blobs: 0,
    encrypted_blobs: 0,
    compressed_blobs: 0,
    mirrored_blobs: 0,
  };

  const filesRow = (await db.get<{ total_files: number }>(
    'SELECT COUNT(*) AS total_files FROM files'
  )) ?? { total_files: 0 };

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

  const diskUsedBytes =
    diskTotalBytes !== null && diskFreeBytes !== null
      ? Math.max(0, diskTotalBytes - diskFreeBytes)
      : null;

  const quotaLimitBytes = config.vaultQuotaBytes ?? null;
  let effectiveLimitBytes: number | null = quotaLimitBytes;

  if (config.storageDriver === 'local') {
    const physicalAvailableLimit = blobRow.stored_bytes + (diskFreeBytes ?? 0);
    effectiveLimitBytes =
      quotaLimitBytes !== null
        ? Math.min(quotaLimitBytes, physicalAvailableLimit)
        : diskFreeBytes !== null
          ? physicalAvailableLimit
          : null;
  }

  const remainingBytes =
    effectiveLimitBytes !== null
      ? Math.max(0, effectiveLimitBytes - blobRow.stored_bytes)
      : null;

  const usedPercent =
    effectiveLimitBytes !== null && effectiveLimitBytes > 0
      ? Math.min(100, (blobRow.stored_bytes / effectiveLimitBytes) * 100)
      : null;

  return {
    logicalBytes: logicalRow.logical_bytes,
    rawUniqueBytes: blobRow.raw_unique_bytes,
    deduplicatedBytes: blobRow.stored_bytes,
    storedBytes: blobRow.stored_bytes,
    dedupSavedBytes: Math.max(0, logicalRow.logical_bytes - blobRow.raw_unique_bytes),
    savedBytes: Math.max(0, logicalRow.logical_bytes - blobRow.stored_bytes),
    compressionSavedBytes: Math.max(0, blobRow.raw_unique_bytes - blobRow.stored_bytes),
    totalVersions: logicalRow.total_versions,
    uniqueBlobs: blobRow.unique_blobs,
    encryptedBlobs: blobRow.encrypted_blobs,
    compressedBlobs: blobRow.compressed_blobs,
    mirroredBlobs: blobRow.mirrored_blobs,
    totalFiles: filesRow.total_files,
    quotaLimitBytes,
    effectiveLimitBytes,
    remainingBytes,
    usedPercent,
    diskFreeBytes,
    diskTotalBytes,
    diskUsedBytes,
  };
}

async function buildFolderBreadcrumbs(
  db: VaultDatabase,
  userId: string,
  folderId: string
): Promise<Array<{ id: string; name: string }>> {
  const crumbs: Array<{ id: string; name: string }> = [];
  let currentId: string | null = folderId;
  const visited = new Set<string>();

  while (currentId && !visited.has(currentId)) {
    visited.add(currentId);
    const perm = await getFolderPermission(db, userId, currentId);
    if (perm === 'none') break;

    const folder: { id: string; name: string; parent_id: string | null } | undefined =
      await db.get('SELECT id, name, parent_id FROM folders WHERE id = ?', currentId);

    if (!folder) break;
    crumbs.unshift({ id: folder.id, name: folder.name });
    currentId = folder.parent_id;
  }

  return crumbs;
}

function classifyFileCategory(filename: string, mimeType: string): string {
  const ext = path.extname(filename).toLowerCase();
  const mime = (mimeType || '').toLowerCase();

  if (
    ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.svg', '.heic', '.heif', '.bmp', '.tiff', '.tif', '.ico', '.avif'].includes(ext) ||
    mime.startsWith('image/')
  ) {
    return 'Images';
  }
  if (
    ['.mp4', '.mov', '.mkv', '.webm', '.avi', '.m4v', '.wmv', '.flv'].includes(ext) ||
    mime.startsWith('video/')
  ) {
    return 'Videos';
  }
  if (
    ['.mp3', '.wav', '.m4a', '.flac', '.ogg', '.aac', '.opus'].includes(ext) ||
    mime.startsWith('audio/')
  ) {
    return 'Audio';
  }
  if (
    ['.xlsx', '.xls', '.csv', '.tsv', '.ods', '.numbers'].includes(ext) ||
    mime.includes('spreadsheet') ||
    mime === 'text/csv'
  ) {
    return 'Spreadsheets';
  }
  if (
    ['.pdf', '.doc', '.docx', '.odt', '.rtf', '.ppt', '.pptx', '.key', '.pages', '.epub'].includes(ext) ||
    mime === 'application/pdf' ||
    mime.includes('wordprocessing') ||
    mime.includes('presentation')
  ) {
    return 'Documents';
  }
  if (
    [
      '.txt', '.md', '.markdown', '.log', '.json', '.xml', '.yaml', '.yml',
      '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.py', '.java', '.c',
      '.cpp', '.h', '.go', '.rs', '.rb', '.php', '.sh', '.sql', '.css', '.html', '.htm',
    ].includes(ext) ||
    mime.startsWith('text/') ||
    mime === 'application/json' ||
    mime === 'application/xml'
  ) {
    return 'Code & Text';
  }
  if (['.zip', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar'].includes(ext)) {
    return 'Archives';
  }
  return 'Other';
}

export function registerFileRoutes(
  app: FastifyInstance,
  db: VaultDatabase,
  storage: StorageDriver,
  config: AppConfig
): void {
  app.get('/api/vault', { preHandler: requireAuth }, async (request) => {
    const user = request.authUser!;

    const rootFolders = await db.all(
      `SELECT f.id, f.name, f.owner_id, f.parent_id, f.created_at, u.name AS owner_name
       FROM folders f
       JOIN users u ON u.id = f.owner_id
       WHERE f.owner_id = ? AND f.parent_id IS NULL
       ORDER BY f.name ASC`,
      user.id
    );

    const rootFiles = await db.all<FileRowSummary>(
      `SELECT f.id, f.owner_id, u.name AS owner_name, u.email AS owner_email, f.folder_id, f.name,
              f.current_version_id, f.created_at, f.updated_at,
              v.version_number, v.size_bytes, v.declared_mime, v.detected_mime, v.blob_hash
       FROM files f
       JOIN users u ON u.id = f.owner_id
       JOIN file_versions v ON v.id = f.current_version_id
       WHERE f.owner_id = ? AND f.folder_id IS NULL
       ORDER BY f.updated_at DESC`,
      user.id
    );

    const sharedFolders = await db.all(
      `SELECT f.id, f.name, f.owner_id, f.parent_id, f.created_at,
              u.name AS owner_name, u.email AS owner_email, s.permission
       FROM shares s
       JOIN folders f ON f.id = s.resource_id
       JOIN users u ON u.id = f.owner_id
       WHERE s.resource_type = 'folder' AND s.target_user_id = ? AND f.owner_id != ?
       ORDER BY f.name ASC`,
      user.id,
      user.id
    );

    const sharedFiles = await db.all(
      `SELECT f.id, f.owner_id, u.name AS owner_name, u.email AS owner_email, f.folder_id, f.name,
              f.current_version_id, f.created_at, f.updated_at,
              v.version_number, v.size_bytes, v.declared_mime, v.detected_mime, v.blob_hash,
              s.permission
       FROM shares s
       JOIN files f ON f.id = s.resource_id
       JOIN users u ON u.id = f.owner_id
       JOIN file_versions v ON v.id = f.current_version_id
       WHERE s.resource_type = 'file' AND s.target_user_id = ? AND f.owner_id != ?
       ORDER BY f.updated_at DESC`,
      user.id,
      user.id
    );

    return {
      rootFolders,
      rootFiles: rootFiles.map((f) => ({ ...f, permission: 'owner' as PermissionLevel })),
      sharedFolders,
      sharedFiles,
      storageStats: await queryStorageStats(db, config),
    };
  });

  app.get('/api/folders/:id/contents', { preHandler: requireAuth }, async (request, reply) => {
    const user = request.authUser!;
    const { id } = request.params as { id: string };

    const permission = await getFolderPermission(db, user.id, id);
    if (permission === 'none') {
      return reply.code(403).send({ error: 'Access denied to this folder' });
    }

    const folder = await db.get(
      `SELECT f.id, f.name, f.owner_id, f.parent_id, f.created_at, u.name AS owner_name, u.email AS owner_email
       FROM folders f
       JOIN users u ON u.id = f.owner_id
       WHERE f.id = ?`,
      id
    );

    if (!folder) {
      return reply.code(404).send({ error: 'Folder not found' });
    }

    const subFolders = await db.all<Record<string, unknown>>(
      `SELECT f.id, f.name, f.owner_id, f.parent_id, f.created_at, u.name AS owner_name
       FROM folders f
       JOIN users u ON u.id = f.owner_id
       WHERE f.parent_id = ?
       ORDER BY f.name ASC`,
      id
    );

    const files = await db.all<FileRowSummary>(
      `SELECT f.id, f.owner_id, u.name AS owner_name, u.email AS owner_email, f.folder_id, f.name,
              f.current_version_id, f.created_at, f.updated_at,
              v.version_number, v.size_bytes, v.declared_mime, v.detected_mime, v.blob_hash
       FROM files f
       JOIN users u ON u.id = f.owner_id
       JOIN file_versions v ON v.id = f.current_version_id
       WHERE f.folder_id = ?
       ORDER BY f.name ASC`,
      id
    );

    return {
      folder,
      permission,
      breadcrumbs: await buildFolderBreadcrumbs(db, user.id, id),
      folders: subFolders.map((sf) => ({ ...sf, permission })),
      files: files.map((file) => ({ ...file, permission })),
    };
  });

  app.post('/api/folders', { preHandler: requireAuth }, async (request, reply) => {
    const user = request.authUser!;
    const body = (request.body ?? {}) as { name?: string; parentId?: string | null };
    const name = sanitizeSegment(body.name || '');
    if (!name) {
      return reply.code(400).send({ error: 'Valid folder name is required' });
    }

    const parentId = body.parentId || null;
    let ownerId = user.id;

    if (parentId) {
      const perm = await getFolderPermission(db, user.id, parentId);
      if (!canPerform(perm, 'edit')) {
        return reply.code(403).send({ error: 'Insufficient permission to create subfolder here' });
      }
      const parentRow = await db.get<{ owner_id: string }>(
        'SELECT owner_id FROM folders WHERE id = ?',
        parentId
      );
      if (!parentRow) {
        return reply.code(404).send({ error: 'Parent folder not found' });
      }
      ownerId = parentRow.owner_id;
    }

    const folderId = crypto.randomUUID();
    const now = Date.now();
    await db.run(
      'INSERT INTO folders (id, owner_id, parent_id, name, created_at) VALUES (?, ?, ?, ?, ?)',
      folderId,
      ownerId,
      parentId,
      name,
      now
    );

    await logAudit(db, user.id, 'folder.create', 'folder', folderId, { name, parentId });

    return reply.code(201).send({
      folder: { id: folderId, owner_id: ownerId, parent_id: parentId, name, created_at: now },
    });
  });

  app.get('/api/folders/tree', { preHandler: requireAuth }, async (request) => {
    const user = request.authUser!;
    const allFolders = await db.all<{
      id: string;
      owner_id: string;
      parent_id: string | null;
      name: string;
    }>('SELECT id, owner_id, parent_id, name FROM folders ORDER BY name ASC');

    const byId = new Map(allFolders.map((f) => [f.id, f]));
    const editableFolders: Array<{
      id: string;
      owner_id: string;
      parent_id: string | null;
      name: string;
      path: string;
    }> = [];

    for (const folder of allFolders) {
      const perm = await getFolderPermission(db, user.id, folder.id);
      if (!canPerform(perm, 'edit')) continue;

      const segments: string[] = [];
      let current: { id: string; parent_id: string | null; name: string } | undefined = folder;
      const visited = new Set<string>();
      while (current && !visited.has(current.id)) {
        visited.add(current.id);
        segments.unshift(current.name);
        current = current.parent_id ? byId.get(current.parent_id) : undefined;
      }

      editableFolders.push({
        id: folder.id,
        owner_id: folder.owner_id,
        parent_id: folder.parent_id,
        name: folder.name,
        path: segments.join(' / '),
      });
    }

    editableFolders.sort((a, b) => a.path.localeCompare(b.path));
    return { folders: editableFolders };
  });

  app.post('/api/vault/move', { preHandler: requireAuth }, async (request, reply) => {
    const user = request.authUser!;
    const body = (request.body ?? {}) as {
      fileIds?: string[];
      folderIds?: string[];
      targetFolderId?: string | null;
    };

    const fileIds = [...new Set(Array.isArray(body.fileIds) ? body.fileIds.filter(Boolean) : [])];
    const folderIds = [...new Set(Array.isArray(body.folderIds) ? body.folderIds.filter(Boolean) : [])];
    const targetFolderId = body.targetFolderId || null;

    if (fileIds.length === 0 && folderIds.length === 0) {
      return reply.code(400).send({ error: 'Select at least one file or folder to move' });
    }

    let targetOwnerId = user.id;
    const ancestorIds = new Set<string>();

    if (targetFolderId) {
      const targetRow = await db.get<{ id: string; owner_id: string; parent_id: string | null }>(
        'SELECT id, owner_id, parent_id FROM folders WHERE id = ?',
        targetFolderId
      );
      if (!targetRow) {
        return reply.code(404).send({ error: 'Destination folder not found' });
      }
      const targetPerm = await getFolderPermission(db, user.id, targetFolderId);
      if (!canPerform(targetPerm, 'edit')) {
        return reply.code(403).send({ error: 'Insufficient permission to move items into this folder' });
      }
      targetOwnerId = targetRow.owner_id;

      // Walk ancestors of destination folder to prevent folder cycles
      let curId: string | null = targetRow.id;
      while (curId && !ancestorIds.has(curId)) {
        ancestorIds.add(curId);
        const cur: { parent_id: string | null } | undefined = await db.get(
          'SELECT parent_id FROM folders WHERE id = ?',
          curId
        );
        curId = cur?.parent_id ?? null;
      }
    }

    const foldersToMove: Array<{ id: string; name: string }> = [];
    for (const folderId of folderIds) {
      const folder = await db.get<{
        id: string;
        owner_id: string;
        parent_id: string | null;
        name: string;
      }>('SELECT id, owner_id, parent_id, name FROM folders WHERE id = ?', folderId);
      if (!folder) {
        return reply.code(404).send({ error: 'One of the selected folders no longer exists' });
      }
      const perm = await getFolderPermission(db, user.id, folder.id);
      if (!canPerform(perm, 'edit')) {
        return reply.code(403).send({ error: `No permission to move folder "${folder.name}"` });
      }
      if (folder.owner_id !== targetOwnerId) {
        return reply.code(400).send({ error: `Cannot move "${folder.name}" across different vault owners` });
      }
      if (ancestorIds.has(folder.id)) {
        return reply.code(400).send({ error: `Cannot move folder "${folder.name}" into itself or a subfolder` });
      }
      if (folder.parent_id === targetFolderId) {
        continue;
      }
      foldersToMove.push({ id: folder.id, name: folder.name });
    }

    const filesToMove: Array<{ id: string; name: string }> = [];
    for (const fileId of fileIds) {
      const file = await db.get<{
        id: string;
        owner_id: string;
        folder_id: string | null;
        name: string;
      }>('SELECT id, owner_id, folder_id, name FROM files WHERE id = ?', fileId);
      if (!file) {
        return reply.code(404).send({ error: 'One of the selected files no longer exists' });
      }
      const perm = await getFilePermission(db, user.id, file.id);
      if (!canPerform(perm, 'edit')) {
        return reply.code(403).send({ error: `No permission to move file "${file.name}"` });
      }
      if (file.owner_id !== targetOwnerId) {
        return reply.code(400).send({ error: `Cannot move "${file.name}" across different vault owners` });
      }
      if (file.folder_id === targetFolderId) {
        continue;
      }
      filesToMove.push({ id: file.id, name: file.name });
    }

    const now = Date.now();
    try {
      await db.transaction(async (tx) => {
        for (const folder of foldersToMove) {
          const dup = targetFolderId
            ? await tx.get<{ id: string }>(
                'SELECT id FROM folders WHERE parent_id = ? AND name = ? AND id != ? LIMIT 1',
                targetFolderId,
                folder.name,
                folder.id
              )
            : await tx.get<{ id: string }>(
                'SELECT id FROM folders WHERE parent_id IS NULL AND owner_id = ? AND name = ? AND id != ? LIMIT 1',
                targetOwnerId,
                folder.name,
                folder.id
              );
          if (dup) {
            throw Object.assign(
              new Error(`A folder named "${folder.name}" already exists in the destination`),
              { statusCode: 409 }
            );
          }
          await tx.run('UPDATE folders SET parent_id = ? WHERE id = ?', targetFolderId, folder.id);
        }

        for (const file of filesToMove) {
          const dup = targetFolderId
            ? await tx.get<{ id: string }>(
                'SELECT id FROM files WHERE folder_id = ? AND name = ? AND id != ? LIMIT 1',
                targetFolderId,
                file.name,
                file.id
              )
            : await tx.get<{ id: string }>(
                'SELECT id FROM files WHERE folder_id IS NULL AND owner_id = ? AND name = ? AND id != ? LIMIT 1',
                targetOwnerId,
                file.name,
                file.id
              );
          if (dup) {
            throw Object.assign(
              new Error(`A file named "${file.name}" already exists in the destination`),
              { statusCode: 409 }
            );
          }
          await tx.run(
            'UPDATE files SET folder_id = ?, updated_at = ? WHERE id = ?',
            targetFolderId,
            now,
            file.id
          );
        }
      });
    } catch (err) {
      const code = (err as { statusCode?: number }).statusCode;
      if (code === 409) {
        return reply.code(409).send({ error: (err as Error).message });
      }
      throw err;
    }

    await logAudit(db, user.id, 'vault.move', 'folder', targetFolderId || 'root', {
      movedFolders: foldersToMove.length,
      movedFiles: filesToMove.length,
    });

    return {
      ok: true,
      targetFolderId,
      movedFolders: foldersToMove.length,
      movedFiles: filesToMove.length,
    };
  });

  app.post('/api/folders/auto-sort', { preHandler: requireAuth }, async (request, reply) => {
    const user = request.authUser!;
    const body = (request.body ?? {}) as { parentFolderId?: string | null };
    const parentFolderId = body.parentFolderId || null;

    let ownerId = user.id;
    if (parentFolderId) {
      const perm = await getFolderPermission(db, user.id, parentFolderId);
      if (!canPerform(perm, 'edit')) {
        return reply.code(403).send({ error: 'Insufficient permission to sort this folder' });
      }
      const parentRow = await db.get<{ owner_id: string }>(
        'SELECT owner_id FROM folders WHERE id = ?',
        parentFolderId
      );
      if (!parentRow) {
        return reply.code(404).send({ error: 'Folder not found' });
      }
      ownerId = parentRow.owner_id;
    }

    const filesInFolder = parentFolderId
      ? await db.all<{ id: string; name: string; declared_mime: string; detected_mime: string }>(
          `SELECT fi.id, fi.name, fv.declared_mime, fv.detected_mime
           FROM files fi
           JOIN file_versions fv ON fv.id = fi.current_version_id
           WHERE fi.folder_id = ?`,
          parentFolderId
        )
      : await db.all<{ id: string; name: string; declared_mime: string; detected_mime: string }>(
          `SELECT fi.id, fi.name, fv.declared_mime, fv.detected_mime
           FROM files fi
           JOIN file_versions fv ON fv.id = fi.current_version_id
           WHERE fi.folder_id IS NULL AND fi.owner_id = ?`,
          ownerId
        );

    if (filesInFolder.length === 0) {
      return { ok: true, moved: 0, skipped: 0, foldersCreated: 0, categories: {} };
    }

    const existingSubfolders = parentFolderId
      ? await db.all<{ id: string; name: string }>(
          'SELECT id, name FROM folders WHERE parent_id = ?',
          parentFolderId
        )
      : await db.all<{ id: string; name: string }>(
          'SELECT id, name FROM folders WHERE parent_id IS NULL AND owner_id = ?',
          ownerId
        );

    const folderByLowerName = new Map(existingSubfolders.map((f) => [f.name.toLowerCase(), f.id]));
    const now = Date.now();
    let moved = 0;
    let skipped = 0;
    let foldersCreated = 0;
    const categories: Record<string, number> = {};

    await db.transaction(async (tx) => {
      for (const file of filesInFolder) {
        const category = classifyFileCategory(file.name, file.detected_mime || file.declared_mime);
        let categoryFolderId = folderByLowerName.get(category.toLowerCase());
        if (!categoryFolderId) {
          categoryFolderId = crypto.randomUUID();
          await tx.run(
            'INSERT INTO folders (id, owner_id, parent_id, name, created_at) VALUES (?, ?, ?, ?, ?)',
            categoryFolderId,
            ownerId,
            parentFolderId,
            category,
            now
          );
          folderByLowerName.set(category.toLowerCase(), categoryFolderId);
          foldersCreated += 1;
        }

        const dup = await tx.get<{ id: string }>(
          'SELECT id FROM files WHERE folder_id = ? AND name = ? AND id != ? LIMIT 1',
          categoryFolderId,
          file.name,
          file.id
        );
        if (dup) {
          skipped += 1;
          continue;
        }

        await tx.run(
          'UPDATE files SET folder_id = ?, updated_at = ? WHERE id = ?',
          categoryFolderId,
          now,
          file.id
        );
        moved += 1;
        categories[category] = (categories[category] ?? 0) + 1;
      }
    });

    await logAudit(db, user.id, 'folder.auto_sort', 'folder', parentFolderId || 'root', {
      moved,
      skipped,
      foldersCreated,
      categories,
    });

    return { ok: true, moved, skipped, foldersCreated, categories };
  });

  const decrementAndCollectBlobs = async (
    tx: DbQueryRunner,
    blobRows: Array<{ blob_hash: string }>,
    blobsToDelete: Set<string>
  ): Promise<number> => {
    let freedBytes = 0;
    for (const row of blobRows) {
      await tx.run('UPDATE blobs SET ref_count = ref_count - 1 WHERE sha256 = ?', row.blob_hash);
      const blob = await tx.get<{
        storage_key: string;
        ref_count: number;
        stored_bytes: number;
        size_bytes: number;
      }>(
        'SELECT storage_key, ref_count, stored_bytes, size_bytes FROM blobs WHERE sha256 = ?',
        row.blob_hash
      );
      if (blob && blob.ref_count <= 0) {
        await tx.run('DELETE FROM blobs WHERE sha256 = ?', row.blob_hash);
        blobsToDelete.add(blob.storage_key);
        freedBytes += blob.stored_bytes > 0 ? blob.stored_bytes : blob.size_bytes;
      }
    }
    return freedBytes;
  };

  app.post('/api/vault/remove', { preHandler: requireAuth }, async (request, reply) => {
    const user = request.authUser!;
    const body = (request.body ?? {}) as { fileIds?: string[]; folderIds?: string[] };
    const fileIds = [...new Set(Array.isArray(body.fileIds) ? body.fileIds.filter(Boolean) : [])];
    const folderIds = [...new Set(Array.isArray(body.folderIds) ? body.folderIds.filter(Boolean) : [])];

    if (fileIds.length === 0 && folderIds.length === 0) {
      return reply.code(400).send({ error: 'Select at least one file or folder to remove from storage' });
    }

    for (const folderId of folderIds) {
      const perm = await getFolderPermission(db, user.id, folderId);
      if (!canPerform(perm, 'edit')) {
        return reply.code(403).send({ error: 'Insufficient permission to remove one of the selected folders' });
      }
    }
    for (const fileId of fileIds) {
      const perm = await getFilePermission(db, user.id, fileId);
      if (!canPerform(perm, 'edit')) {
        return reply.code(403).send({ error: 'Insufficient permission to remove one of the selected files' });
      }
    }

    const blobsToDelete = new Set<string>();
    let freedBytes = 0;
    let removedFolders = 0;
    let removedFiles = 0;

    await db.transaction(async (tx) => {
      for (const folderId of folderIds) {
        const exists = await tx.get<{ id: string }>('SELECT id FROM folders WHERE id = ?', folderId);
        if (!exists) continue;
        const descendantBlobs = await tx.all<{ blob_hash: string }>(
          `WITH RECURSIVE tree(fid) AS (
             SELECT CAST(? AS TEXT)
             UNION ALL
             SELECT f.id FROM folders f JOIN tree t ON f.parent_id = t.fid
           )
           SELECT fv.blob_hash
           FROM file_versions fv
           JOIN files fi ON fi.id = fv.file_id
           WHERE fi.folder_id IN (SELECT fid FROM tree)`,
          folderId
        );
        await tx.run("DELETE FROM shares WHERE resource_type = 'folder' AND resource_id = ?", folderId);
        await tx.run('DELETE FROM folders WHERE id = ?', folderId);
        freedBytes += await decrementAndCollectBlobs(tx, descendantBlobs, blobsToDelete);
        removedFolders += 1;
      }

      for (const fileId of fileIds) {
        const exists = await tx.get<{ id: string }>('SELECT id FROM files WHERE id = ?', fileId);
        if (!exists) continue;
        const versions = await tx.all<{ blob_hash: string }>(
          'SELECT blob_hash FROM file_versions WHERE file_id = ?',
          fileId
        );
        await tx.run("DELETE FROM shares WHERE resource_type = 'file' AND resource_id = ?", fileId);
        await tx.run('DELETE FROM files WHERE id = ?', fileId);
        freedBytes += await decrementAndCollectBlobs(tx, versions, blobsToDelete);
        removedFiles += 1;
      }
    });

    for (const key of blobsToDelete) {
      await storage.deleteBlob(key).catch(() => undefined);
    }

    await logAudit(db, user.id, 'vault.remove_from_storage', 'vault', 'bulk', {
      removedFolders,
      removedFiles,
      freedBytes,
    });

    return { ok: true, removedFolders, removedFiles, freedBytes };
  });

  app.delete('/api/folders/:id', { preHandler: requireAuth }, async (request, reply) => {
    const user = request.authUser!;
    const { id } = request.params as { id: string };
    const perm = await getFolderPermission(db, user.id, id);
    if (!canPerform(perm, 'edit')) {
      return reply.code(403).send({ error: 'Insufficient permission to delete this folder' });
    }

    const blobsToDelete = new Set<string>();
    let freedBytes = 0;

    await db.transaction(async (tx) => {
      const descendantBlobs = await tx.all<{ blob_hash: string }>(
        `WITH RECURSIVE tree(fid) AS (
           SELECT CAST(? AS TEXT)
           UNION ALL
           SELECT f.id FROM folders f JOIN tree t ON f.parent_id = t.fid
         )
         SELECT fv.blob_hash
         FROM file_versions fv
         JOIN files fi ON fi.id = fv.file_id
         WHERE fi.folder_id IN (SELECT fid FROM tree)`,
        id
      );
      await tx.run("DELETE FROM shares WHERE resource_type = 'folder' AND resource_id = ?", id);
      await tx.run('DELETE FROM folders WHERE id = ?', id);
      freedBytes += await decrementAndCollectBlobs(tx, descendantBlobs, blobsToDelete);
    });

    for (const key of blobsToDelete) {
      await storage.deleteBlob(key).catch(() => undefined);
    }

    await logAudit(db, user.id, 'folder.delete', 'folder', id, { freedBytes });
    return { ok: true, freedBytes };
  });

  app.get('/api/files/:id', { preHandler: requireAuth }, async (request, reply) => {
    const user = request.authUser!;
    const { id } = request.params as { id: string };
    const permission = await getFilePermission(db, user.id, id);
    if (permission === 'none') {
      return reply.code(403).send({ error: 'Access denied to this file' });
    }

    const file = await db.get(
      `SELECT f.id, f.owner_id, u.name AS owner_name, u.email AS owner_email, f.folder_id, f.name,
              f.current_version_id, f.created_at, f.updated_at
       FROM files f
       JOIN users u ON u.id = f.owner_id
       WHERE f.id = ?`,
      id
    );

    if (!file) {
      return reply.code(404).send({ error: 'File not found' });
    }

    const versions = await db.all(
      `SELECT v.id, v.file_id, v.version_number, v.blob_hash, v.size_bytes, v.declared_mime,
              v.detected_mime, v.uploaded_by, u.name AS uploader_name, u.email AS uploader_email,
              v.note, v.source_kind, v.created_at,
              b.encrypted, b.encoding, b.stored_bytes, b.mirrored
       FROM file_versions v
       JOIN users u ON u.id = v.uploaded_by
       JOIN blobs b ON b.sha256 = v.blob_hash
       WHERE v.file_id = ?
       ORDER BY v.version_number DESC`,
      id
    );

    const shares =
      permission === 'owner'
        ? await db.all(
            `SELECT s.id, s.permission, s.created_at, u.id AS user_id, u.name, u.email
             FROM shares s
             JOIN users u ON u.id = s.target_user_id
             WHERE s.resource_type = 'file' AND s.resource_id = ?`,
            id
          )
        : [];

    const audit = await db.all(
      `SELECT a.id, a.action, a.details_json, a.created_at, u.name AS actor_name, u.email AS actor_email
       FROM audit_logs a
       LEFT JOIN users u ON u.id = a.actor_id
       WHERE a.resource_type = 'file' AND a.resource_id = ?
       ORDER BY a.created_at DESC
       LIMIT 50`,
      id
    );

    await logAudit(db, user.id, 'file.view_meta', 'file', id, {});

    return {
      file,
      permission,
      versions,
      shares,
      audit,
    };
  });

  app.delete('/api/files/:id', { preHandler: requireAuth }, async (request, reply) => {
    const user = request.authUser!;
    const { id } = request.params as { id: string };
    const perm = await getFilePermission(db, user.id, id);
    if (!canPerform(perm, 'edit')) {
      return reply.code(403).send({ error: 'Insufficient permission to delete this file' });
    }

    const blobsToDelete = new Set<string>();
    let freedBytes = 0;

    await db.transaction(async (tx) => {
      const versions = await tx.all<{ blob_hash: string }>(
        'SELECT blob_hash FROM file_versions WHERE file_id = ?',
        id
      );
      await tx.run("DELETE FROM shares WHERE resource_type = 'file' AND resource_id = ?", id);
      await tx.run('DELETE FROM files WHERE id = ?', id);
      freedBytes += await decrementAndCollectBlobs(tx, versions, blobsToDelete);
    });

    for (const key of blobsToDelete) {
      await storage.deleteBlob(key).catch(() => undefined);
    }

    await logAudit(db, user.id, 'file.delete', 'file', id, { freedBytes });
    return { ok: true, freedBytes };
  });

  app.post('/api/files/:id/restore', { preHandler: requireAuth }, async (request, reply) => {
    const user = request.authUser!;
    const { id } = request.params as { id: string };
    const { versionId } = (request.body ?? {}) as { versionId?: string };
    const perm = await getFilePermission(db, user.id, id);
    if (!canPerform(perm, 'annotate')) {
      return reply.code(403).send({ error: 'Insufficient permission to restore versions' });
    }

    const sourceVersion = await db.get<{
      id: string;
      version_number: number;
      blob_hash: string;
      size_bytes: number;
      declared_mime: string;
      detected_mime: string;
    }>('SELECT * FROM file_versions WHERE id = ? AND file_id = ?', versionId || '', id);

    if (!sourceVersion) {
      return reply.code(404).send({ error: 'Version not found' });
    }

    const newVersionId = crypto.randomUUID();
    const now = Date.now();
    let nextNum = 1;

    await db.transaction(async (tx) => {
      const maxRow = await tx.get<{ max_ver: number }>(
        'SELECT COALESCE(MAX(version_number), 0) AS max_ver FROM file_versions WHERE file_id = ?',
        id
      );
      nextNum = (maxRow?.max_ver ?? 0) + 1;

      await tx.run('UPDATE blobs SET ref_count = ref_count + 1 WHERE sha256 = ?', sourceVersion.blob_hash);
      await tx.run(
        `INSERT INTO file_versions (
          id, file_id, version_number, blob_hash, size_bytes, declared_mime, detected_mime,
          uploaded_by, note, source_kind, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'restore', ?)`,
        newVersionId,
        id,
        nextNum,
        sourceVersion.blob_hash,
        sourceVersion.size_bytes,
        sourceVersion.declared_mime,
        sourceVersion.detected_mime,
        user.id,
        `Restored from v${sourceVersion.version_number}`,
        now
      );
      await tx.run('UPDATE files SET current_version_id = ?, updated_at = ? WHERE id = ?', newVersionId, now, id);
    });

    await logAudit(db, user.id, 'file.version_restore', 'file', id, {
      fromVersion: sourceVersion.version_number,
      newVersion: nextNum,
    });

    return { versionId: newVersionId, versionNumber: nextNum };
  });

  app.get('/api/files/:id/inline', { preHandler: requireAuth }, async (request, reply) => {
    const user = request.authUser!;
    const { id } = request.params as { id: string };
    const query = request.query as { versionId?: string; rawText?: string; download?: string };

    const perm = await getFilePermission(db, user.id, id);
    if (perm === 'none') {
      return reply.code(403).send({ error: 'Access denied' });
    }

    const file = await db.get<{ id: string; name: string; current_version_id: string }>(
      'SELECT id, name, current_version_id FROM files WHERE id = ?',
      id
    );

    if (!file) {
      return reply.code(404).send({ error: 'File not found' });
    }

    const targetVersionId = query.versionId || file.current_version_id;
    const version = await db.get<
      {
        id: string;
        blob_hash: string;
        declared_mime: string;
        detected_mime: string;
      } & BlobRecordMeta
    >(
      `SELECT v.id, v.blob_hash, v.size_bytes, v.declared_mime, v.detected_mime,
              b.storage_driver, b.storage_key, b.stored_bytes, b.encoding, b.encrypted, b.salt_hex, b.mirrored
       FROM file_versions v
       JOIN blobs b ON b.sha256 = v.blob_hash
       WHERE v.id = ? AND v.file_id = ?`,
      targetVersionId,
      id
    );

    if (!version) {
      return reply.code(404).send({ error: 'Version not found' });
    }

    const { effectiveMime, isActiveScriptRisk } = resolveSafeMime(
      file.name,
      version.detected_mime,
      version.declared_mime
    );

    const forceDownload = query.download === '1';
    const wantRawText = query.rawText === '1';
    const servedMime =
      wantRawText || isActiveScriptRisk ? 'text/plain; charset=utf-8' : effectiveMime;

    const disposition = forceDownload
      ? encodeContentDispositionFilename(file.name).replace(/^inline;/, 'attachment;')
      : encodeContentDispositionFilename(file.name);

    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Cache-Control', 'private, no-store');
    reply.header('Cross-Origin-Resource-Policy', 'same-origin');
    reply.header('Content-Disposition', disposition);
    reply.header('Accept-Ranges', 'bytes');
    reply.header(
      'Content-Security-Policy',
      "default-src 'none'; sandbox; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'unsafe-inline'"
    );
    reply.header('Content-Type', servedMime);

    if (version.size_bytes === 0) {
      return reply.code(200).send(Buffer.alloc(0));
    }

    const blobMeta: BlobRecordMeta = {
      sha256: version.blob_hash,
      storage_driver: version.storage_driver,
      storage_key: version.storage_key,
      size_bytes: version.size_bytes,
      stored_bytes: version.stored_bytes,
      encoding: version.encoding,
      encrypted: version.encrypted,
      salt_hex: version.salt_hex,
      mirrored: version.mirrored,
    };

    const range = parseByteRange(request.headers.range, version.size_bytes);
    if (range === 'invalid') {
      reply.header('Content-Range', `bytes */${version.size_bytes}`);
      return reply.code(416).send({ error: 'Requested range not satisfiable' });
    }

    if (range) {
      const { stream, contentLength } = await storage.openBlobStream(blobMeta, range);
      reply.code(206);
      reply.header('Content-Range', `bytes ${range.start}-${range.end}/${version.size_bytes}`);
      reply.header('Content-Length', contentLength);
      return reply.send(stream);
    }

    const { stream, contentLength } = await storage.openBlobStream(blobMeta);
    reply.code(200);
    reply.header('Content-Length', contentLength);
    return reply.send(stream);
  });

  app.get('/api/shares', { preHandler: requireAuth }, async (request, reply) => {
    const user = request.authUser!;
    const { resourceType, resourceId } = request.query as {
      resourceType?: 'folder' | 'file';
      resourceId?: string;
    };

    if ((resourceType !== 'folder' && resourceType !== 'file') || !resourceId) {
      return reply.code(400).send({ error: 'resourceType and resourceId are required' });
    }

    const perm =
      resourceType === 'folder'
        ? await getFolderPermission(db, user.id, resourceId)
        : await getFilePermission(db, user.id, resourceId);

    if (perm !== 'owner') {
      return reply.code(403).send({ error: 'Only the resource owner can manage shares' });
    }

    const shares = await db.all(
      `SELECT s.id, s.permission, s.created_at, u.id AS user_id, u.name, u.email
       FROM shares s
       JOIN users u ON u.id = s.target_user_id
       WHERE s.resource_type = ? AND s.resource_id = ?
       ORDER BY u.name ASC`,
      resourceType,
      resourceId
    );

    return { shares };
  });

  app.post('/api/shares', { preHandler: requireAuth }, async (request, reply) => {
    const user = request.authUser!;
    const body = (request.body ?? {}) as {
      resourceType?: 'folder' | 'file';
      resourceId?: string;
      targetEmail?: string;
      permission?: 'view' | 'annotate' | 'edit';
    };

    if (
      (body.resourceType !== 'folder' && body.resourceType !== 'file') ||
      !body.resourceId ||
      !body.targetEmail ||
      (body.permission !== 'view' && body.permission !== 'annotate' && body.permission !== 'edit')
    ) {
      return reply.code(400).send({ error: 'Invalid share payload' });
    }

    const perm =
      body.resourceType === 'folder'
        ? await getFolderPermission(db, user.id, body.resourceId)
        : await getFilePermission(db, user.id, body.resourceId);

    if (perm !== 'owner') {
      return reply.code(403).send({ error: 'Only the owner can share this item' });
    }

    const target = await db.get<{ id: string; name: string; email: string }>(
      'SELECT id, name, email FROM users WHERE email = ?',
      body.targetEmail.trim().toLowerCase()
    );

    if (!target) {
      return reply.code(404).send({ error: 'No collaborator account found with that email' });
    }
    if (target.id === user.id) {
      return reply.code(400).send({ error: 'You already own this item' });
    }

    const shareId = crypto.randomUUID();
    const now = Date.now();
    await db.run(
      `INSERT INTO shares (id, resource_type, resource_id, target_user_id, permission, granted_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(resource_type, resource_id, target_user_id)
       DO UPDATE SET permission = excluded.permission, granted_by = excluded.granted_by`,
      shareId,
      body.resourceType,
      body.resourceId,
      target.id,
      body.permission,
      user.id,
      now
    );

    await logAudit(db, user.id, 'share.upsert', body.resourceType, body.resourceId, {
      targetEmail: target.email,
      permission: body.permission,
    });

    return reply.code(201).send({ ok: true, target });
  });

  app.delete('/api/shares/:id', { preHandler: requireAuth }, async (request, reply) => {
    const user = request.authUser!;
    const { id } = request.params as { id: string };

    const share = await db.get<{ id: string; resource_type: 'folder' | 'file'; resource_id: string }>(
      'SELECT id, resource_type, resource_id FROM shares WHERE id = ?',
      id
    );

    if (!share) {
      return reply.code(404).send({ error: 'Share not found' });
    }

    const perm =
      share.resource_type === 'folder'
        ? await getFolderPermission(db, user.id, share.resource_id)
        : await getFilePermission(db, user.id, share.resource_id);

    if (perm !== 'owner') {
      return reply.code(403).send({ error: 'Only the owner can revoke sharing' });
    }

    await db.run('DELETE FROM shares WHERE id = ?', id);
    await logAudit(db, user.id, 'share.revoke', share.resource_type, share.resource_id, { shareId: id });
    return { ok: true };
  });
}
