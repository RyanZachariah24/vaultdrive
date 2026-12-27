import type {
  AdminHealth,
  AnnotationRecord,
  AuditEntry,
  AuthStatus,
  AuthUser,
  FileItem,
  FileVersion,
  FolderItem,
  FolderTreeItem,
  IntegrityReport,
  PermissionLevel,
  ShareEntry,
  StorageStats,
} from './types';

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers: {
      ...(init?.body && !(init.body instanceof ArrayBuffer) && !ArrayBuffer.isView(init.body)
        ? { 'Content-Type': 'application/json' }
        : {}),
      ...init?.headers,
    },
  });

  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    try {
      const data = (await res.json()) as { error?: string };
      if (data.error) message = data.error;
    } catch {
      // ignore non-JSON error
    }
    throw new Error(message);
  }

  return res.json() as Promise<T>;
}

export const api = {
  getAuthStatus: () => apiJson<AuthStatus>('/api/auth/status'),

  register: (payload: {
    email: string;
    name: string;
    password: string;
    inviteCode?: string;
  }) =>
    apiJson<{ user: AuthUser }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  login: (payload: { email: string; password: string }) =>
    apiJson<{ user?: AuthUser; mfaRequired?: boolean; mfaToken?: string }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  loginMfa: (payload: { mfaToken: string; code: string }) =>
    apiJson<{ user: AuthUser }>('/api/auth/login/mfa', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  setup2fa: () =>
    apiJson<{ secret: string; otpauthUri: string }>('/api/auth/2fa/setup', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  enable2fa: (payload: { secret: string; code: string }) =>
    apiJson<{ ok: boolean; recoveryCodes: string[] }>('/api/auth/2fa/enable', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  disable2fa: (password: string) =>
    apiJson<{ ok: boolean }>('/api/auth/2fa/disable', {
      method: 'POST',
      body: JSON.stringify({ password }),
    }),

  listSessions: () =>
    apiJson<{
      sessions: Array<{
        id: string;
        userAgent: string;
        expiresAt: number;
        createdAt: number;
        isCurrent: boolean;
      }>;
    }>('/api/auth/sessions'),

  revokeOtherSessions: () =>
    apiJson<{ ok: boolean }>('/api/auth/sessions/others', { method: 'DELETE' }),

  logout: () => apiJson<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),

  listUsers: () => apiJson<{ users: Array<AuthUser & { created_at: number }> }>('/api/users'),

  createInvite: (payload: { email?: string; ttlHours?: number }) =>
    apiJson<{ id: string; inviteCode: string; email: string | null; expiresAt: number }>(
      '/api/invites',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),

  listInvites: () =>
    apiJson<{
      invites: Array<{
        id: string;
        email: string | null;
        expires_at: number;
        used_at: number | null;
        created_at: number;
        used_by_email: string | null;
      }>;
    }>('/api/invites'),

  getAdminHealth: () => apiJson<AdminHealth>('/api/admin/health'),

  verifyIntegrity: () =>
    apiJson<IntegrityReport>('/api/admin/verify-integrity', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  getVaultOverview: () =>
    apiJson<{
      rootFolders: FolderItem[];
      rootFiles: FileItem[];
      sharedFolders: FolderItem[];
      sharedFiles: FileItem[];
      storageStats: StorageStats;
    }>('/api/vault'),

  getFolderContents: (folderId: string) =>
    apiJson<{
      folder: FolderItem;
      permission: PermissionLevel;
      breadcrumbs: Array<{ id: string; name: string }>;
      folders: FolderItem[];
      files: FileItem[];
    }>(`/api/folders/${encodeURIComponent(folderId)}/contents`),

  createFolder: (name: string, parentId: string | null) =>
    apiJson<{ folder: FolderItem }>('/api/folders', {
      method: 'POST',
      body: JSON.stringify({ name, parentId }),
    }),

  deleteFolder: (folderId: string) =>
    apiJson<{ ok: boolean; freedBytes?: number }>(`/api/folders/${encodeURIComponent(folderId)}`, {
      method: 'DELETE',
    }),

  getFolderTree: () =>
    apiJson<{ folders: FolderTreeItem[] }>('/api/folders/tree'),

  moveItems: (payload: {
    fileIds: string[];
    folderIds: string[];
    targetFolderId: string | null;
  }) =>
    apiJson<{
      ok: boolean;
      targetFolderId: string | null;
      movedFolders: number;
      movedFiles: number;
    }>('/api/vault/move', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  removeFromStorage: (payload: { fileIds: string[]; folderIds: string[] }) =>
    apiJson<{
      ok: boolean;
      removedFolders: number;
      removedFiles: number;
      freedBytes: number;
    }>('/api/vault/remove', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  autoSortFolder: (parentFolderId: string | null) =>
    apiJson<{
      ok: boolean;
      moved: number;
      skipped: number;
      foldersCreated: number;
      categories: Record<string, number>;
    }>('/api/folders/auto-sort', {
      method: 'POST',
      body: JSON.stringify({ parentFolderId }),
    }),

  getFileDetails: (fileId: string) =>
    apiJson<{
      file: {
        id: string;
        owner_id: string;
        owner_name: string;
        owner_email: string;
        folder_id: string | null;
        name: string;
        current_version_id: string;
        created_at: number;
        updated_at: number;
      };
      permission: PermissionLevel;
      versions: FileVersion[];
      shares: ShareEntry[];
      audit: AuditEntry[];
    }>(`/api/files/${encodeURIComponent(fileId)}`),

  deleteFile: (fileId: string) =>
    apiJson<{ ok: boolean; freedBytes?: number }>(`/api/files/${encodeURIComponent(fileId)}`, {
      method: 'DELETE',
    }),

  restoreVersion: (fileId: string, versionId: string) =>
    apiJson<{ versionId: string; versionNumber: number }>(
      `/api/files/${encodeURIComponent(fileId)}/restore`,
      {
        method: 'POST',
        body: JSON.stringify({ versionId }),
      }
    ),

  getShares: (resourceType: 'folder' | 'file', resourceId: string) =>
    apiJson<{ shares: ShareEntry[] }>(
      `/api/shares?resourceType=${encodeURIComponent(resourceType)}&resourceId=${encodeURIComponent(resourceId)}`
    ),

  upsertShare: (payload: {
    resourceType: 'folder' | 'file';
    resourceId: string;
    targetEmail: string;
    permission: 'view' | 'annotate' | 'edit';
  }) =>
    apiJson<{ ok: boolean }>('/api/shares', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  revokeShare: (shareId: string) =>
    apiJson<{ ok: boolean }>(`/api/shares/${encodeURIComponent(shareId)}`, {
      method: 'DELETE',
    }),

  getAnnotations: (fileId: string, versionId?: string) =>
    apiJson<{ annotations: AnnotationRecord[] }>(
      `/api/files/${encodeURIComponent(fileId)}/annotations${
        versionId ? `?versionId=${encodeURIComponent(versionId)}` : ''
      }`
    ),

  createAnnotation: (
    fileId: string,
    payload: {
      versionId?: string;
      kind: 'comment' | 'pdf_overlay' | 'image_overlay' | 'timestamp_note';
      anchorLabel?: string;
      body?: string;
      payloadJson?: unknown;
    }
  ) =>
    apiJson<{ annotation: AnnotationRecord }>(
      `/api/files/${encodeURIComponent(fileId)}/annotations`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),

  deleteAnnotation: (annotationId: string) =>
    apiJson<{ ok: boolean }>(`/api/annotations/${encodeURIComponent(annotationId)}`, {
      method: 'DELETE',
    }),
};

export function inlineFileUrl(
  fileId: string,
  opts?: { versionId?: string; rawText?: boolean; download?: boolean }
): string {
  const params = new URLSearchParams();
  if (opts?.versionId) params.set('versionId', opts.versionId);
  if (opts?.rawText) params.set('rawText', '1');
  if (opts?.download) params.set('download', '1');
  const qs = params.toString();
  return `/api/files/${encodeURIComponent(fileId)}/inline${qs ? `?${qs}` : ''}`;
}

export async function uploadBlobInChunks(params: {
  blob: Blob;
  filename: string;
  relativePath?: string;
  declaredMime?: string;
  targetFolderId?: string | null;
  targetFileId?: string | null;
  note?: string;
  sourceKind?: 'upload' | 'in_site_edit' | 'browser_upload';
  onProgress?: (uploadedBytes: number, totalBytes: number) => void;
}): Promise<{
  fileId: string;
  versionId: string;
  versionNumber: number;
  folderId: string | null;
  sha256: string;
  sizeBytes: number;
  mimeType: string;
}> {
  const initRes = await apiJson<{
    uploadId: string;
    maxChunkBytes: number;
    directPresigned?: boolean;
  }>('/api/uploads/init', {
    method: 'POST',
    body: JSON.stringify({
      filename: params.filename,
      relativePath: params.relativePath || '',
      declaredMime: params.declaredMime || params.blob.type || 'application/octet-stream',
      totalBytes: params.blob.size,
      targetFolderId: params.targetFolderId ?? null,
      targetFileId: params.targetFileId ?? null,
      note: params.note || '',
      sourceKind: params.sourceKind || 'upload',
    }),
  });

  const chunkSize = initRes.maxChunkBytes || 8 * 1024 * 1024;
  let offset = 0;

  try {
    if (initRes.directPresigned) {
      const parts: Array<{ PartNumber: number; ETag: string }> = [];
      let partNumber = 1;
      while (offset < params.blob.size) {
        const end = Math.min(offset + chunkSize, params.blob.size);
        const sliceBuffer = await params.blob.slice(offset, end).arrayBuffer();

        const { url } = await apiJson<{ partNumber: number; url: string }>(
          `/api/uploads/${encodeURIComponent(initRes.uploadId)}/sign-part?partNumber=${partNumber}`
        );

        const putRes = await fetch(url, {
          method: 'PUT',
          body: sliceBuffer,
        });
        if (!putRes.ok) {
          throw new Error(`Direct S3 part upload failed (${putRes.status})`);
        }
        const etag = (putRes.headers.get('etag') || '').trim();
        if (!etag) {
          throw new Error('S3 response missing ETag header (ensure bucket CORS exposes ETag)');
        }
        parts.push({ PartNumber: partNumber, ETag: etag });
        partNumber += 1;
        offset = end;
        params.onProgress?.(offset, params.blob.size);
      }

      return await apiJson(`/api/uploads/${encodeURIComponent(initRes.uploadId)}/complete`, {
        method: 'POST',
        body: JSON.stringify({ parts }),
      });
    }

    while (offset < params.blob.size) {
      const end = Math.min(offset + chunkSize, params.blob.size);
      const sliceBuffer = await params.blob.slice(offset, end).arrayBuffer();

      const chunkRes = await fetch(`/api/uploads/${encodeURIComponent(initRes.uploadId)}/chunk`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/octet-stream',
          'x-chunk-offset': String(offset),
        },
        body: sliceBuffer,
      });

      if (!chunkRes.ok) {
        let msg = `Chunk upload failed (${chunkRes.status})`;
        try {
          const err = (await chunkRes.json()) as { error?: string };
          if (err.error) msg = err.error;
        } catch {
          // ignore
        }
        throw new Error(msg);
      }

      offset = end;
      params.onProgress?.(offset, params.blob.size);
    }

    return await apiJson(`/api/uploads/${encodeURIComponent(initRes.uploadId)}/complete`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  } catch (err) {
    await fetch(`/api/uploads/${encodeURIComponent(initRes.uploadId)}`, {
      method: 'DELETE',
      credentials: 'same-origin',
    }).catch(() => undefined);
    throw err;
  }
}

export async function collectDroppedEntries(
  dataTransfer: DataTransfer
): Promise<Array<{ file: File; relativePath: string }>> {
  const results: Array<{ file: File; relativePath: string }> = [];

  async function walkEntry(entry: FileSystemEntry, parentPath: string): Promise<void> {
    if (entry.isFile) {
      const fileEntry = entry as FileSystemFileEntry;
      const file = await new Promise<File>((resolve, reject) => fileEntry.file(resolve, reject));
      results.push({ file, relativePath: parentPath });
      return;
    }

    if (entry.isDirectory) {
      const dirEntry = entry as FileSystemDirectoryEntry;
      const reader = dirEntry.createReader();
      const nextParent = parentPath ? `${parentPath}/${entry.name}` : entry.name;

      while (true) {
        const batch = await new Promise<FileSystemEntry[]>((resolve, reject) =>
          reader.readEntries(resolve, reject)
        );
        if (batch.length === 0) break;
        for (const child of batch) {
          await walkEntry(child, nextParent);
        }
      }
    }
  }

  const items = Array.from(dataTransfer.items || []);
  const entries = items
    .map((item) => item.webkitGetAsEntry?.())
    .filter((entry): entry is FileSystemEntry => Boolean(entry));

  if (entries.length > 0) {
    for (const entry of entries) {
      await walkEntry(entry, '');
    }
    return results;
  }

  for (const file of Array.from(dataTransfer.files)) {
    const rel = file.webkitRelativePath
      ? file.webkitRelativePath.split('/').slice(0, -1).join('/')
      : '';
    results.push({ file, relativePath: rel });
  }
  return results;
}

export function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const exp = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const val = bytes / Math.pow(1024, exp);
  return `${val >= 10 || exp === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[exp]}`;
}
