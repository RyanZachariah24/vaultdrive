import crypto from 'node:crypto';
import type { VaultDatabase } from '../db/schema.js';

export type PermissionLevel = 'none' | 'view' | 'annotate' | 'edit' | 'owner';

const PERMISSION_RANK: Record<PermissionLevel, number> = {
  none: 0,
  view: 1,
  annotate: 2,
  edit: 3,
  owner: 4,
};

export function maxPermission(a: PermissionLevel, b: PermissionLevel): PermissionLevel {
  return PERMISSION_RANK[a] >= PERMISSION_RANK[b] ? a : b;
}

export function canPerform(actual: PermissionLevel, required: Exclude<PermissionLevel, 'none'>): boolean {
  return PERMISSION_RANK[actual] >= PERMISSION_RANK[required];
}

export async function getFolderPermission(
  db: VaultDatabase,
  userId: string,
  folderId: string | null
): Promise<PermissionLevel> {
  if (!folderId) return 'none';

  let best: PermissionLevel = 'none';
  let currentId: string | null = folderId;
  const visited = new Set<string>();

  while (currentId && !visited.has(currentId)) {
    visited.add(currentId);
    const folder: { id: string; owner_id: string; parent_id: string | null } | undefined =
      await db.get('SELECT id, owner_id, parent_id FROM folders WHERE id = ?', currentId);

    if (!folder) break;
    if (folder.owner_id === userId) {
      return 'owner';
    }

    const share = await db.get<{ permission: 'view' | 'annotate' | 'edit' }>(
      "SELECT permission FROM shares WHERE resource_type = 'folder' AND resource_id = ? AND target_user_id = ?",
      currentId,
      userId
    );

    if (share) {
      best = maxPermission(best, share.permission);
    }

    currentId = folder.parent_id;
  }

  return best;
}

export async function getFilePermission(
  db: VaultDatabase,
  userId: string,
  fileId: string
): Promise<PermissionLevel> {
  const file = await db.get<{ id: string; owner_id: string; folder_id: string | null }>(
    'SELECT id, owner_id, folder_id FROM files WHERE id = ?',
    fileId
  );

  if (!file) return 'none';
  if (file.owner_id === userId) return 'owner';

  let best: PermissionLevel = 'none';
  const directShare = await db.get<{ permission: 'view' | 'annotate' | 'edit' }>(
    "SELECT permission FROM shares WHERE resource_type = 'file' AND resource_id = ? AND target_user_id = ?",
    fileId,
    userId
  );

  if (directShare) {
    best = maxPermission(best, directShare.permission);
  }

  if (file.folder_id) {
    best = maxPermission(best, await getFolderPermission(db, userId, file.folder_id));
  }

  return best;
}

export async function logAudit(
  db: VaultDatabase,
  actorId: string | null,
  action: string,
  resourceType: string,
  resourceId: string,
  details: Record<string, unknown> = {}
): Promise<void> {
  await db.run(
    'INSERT INTO audit_logs (id, actor_id, action, resource_type, resource_id, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    crypto.randomUUID(),
    actorId,
    action,
    resourceType,
    resourceId,
    JSON.stringify(details),
    Date.now()
  );
}
