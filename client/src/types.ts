export type PermissionLevel = 'none' | 'view' | 'annotate' | 'edit' | 'owner';

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  role: 'admin' | 'member';
  totpEnabled?: boolean;
}

export interface AuthStatus {
  user: AuthUser | null;
  needsBootstrapAdmin: boolean;
  registrationMode: 'invite' | 'open';
  storageDriver: 'local' | 's3';
  maxChunkBytes: number;
  encryptionEnabled?: boolean;
  compressionEnabled?: boolean;
  hasMirror?: boolean;
  clamavEnabled?: boolean;
}

export interface FolderItem {
  id: string;
  name: string;
  owner_id: string;
  parent_id: string | null;
  created_at: number;
  owner_name?: string;
  owner_email?: string;
  permission?: PermissionLevel;
}

export interface FileItem {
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
  permission: PermissionLevel;
}

export interface FileVersion {
  id: string;
  file_id: string;
  version_number: number;
  blob_hash: string;
  size_bytes: number;
  declared_mime: string;
  detected_mime: string;
  uploaded_by: string;
  uploader_name: string;
  uploader_email: string;
  note: string;
  source_kind: 'upload' | 'in_site_edit' | 'browser_upload' | 'restore';
  created_at: number;
  encrypted?: number;
  encoding?: 'none' | 'zstd';
  stored_bytes?: number;
  mirrored?: number;
}

export interface AnnotationRecord {
  id: string;
  file_id: string;
  version_id: string;
  author_id: string;
  author_name: string;
  author_email: string;
  kind: 'comment' | 'pdf_overlay' | 'image_overlay' | 'timestamp_note';
  anchor_label: string;
  body: string;
  payload_json: string;
  created_at: number;
  updated_at: number;
}

export interface ShareEntry {
  id: string;
  permission: 'view' | 'annotate' | 'edit';
  created_at: number;
  user_id: string;
  name: string;
  email: string;
}

export interface AuditEntry {
  id: string;
  action: string;
  details_json: string;
  created_at: number;
  actor_name: string | null;
  actor_email: string | null;
}

export interface StorageStats {
  logicalBytes: number;
  rawUniqueBytes?: number;
  deduplicatedBytes: number;
  storedBytes?: number;
  savedBytes: number;
  compressionSavedBytes?: number;
  totalVersions: number;
  uniqueBlobs: number;
  encryptedBlobs?: number;
  compressedBlobs?: number;
  mirroredBlobs?: number;
  totalFiles: number;
  quotaLimitBytes?: number | null;
  effectiveLimitBytes?: number | null;
  remainingBytes?: number | null;
  usedPercent?: number | null;
  diskFreeBytes?: number | null;
  diskTotalBytes?: number | null;
  diskUsedBytes?: number | null;
}

export interface AdminHealth {
  storageDriver: 'local' | 's3';
  hasMirror: boolean;
  encryptionEnabled: boolean;
  compressionEnabled: boolean;
  masterKeyFingerprint: string;
  clamavEnabled: boolean;
  s3Bucket: string | null;
  mirrorTarget: string | null;
  diskFreeBytes: number | null;
  diskTotalBytes: number | null;
  openUploads: number;
  blobTotals: {
    unique_blobs: number;
    raw_bytes: number;
    stored_bytes: number;
    encrypted_blobs: number;
    compressed_blobs: number;
    mirrored_blobs: number;
  };
  securityEvents: Array<{
    id: string;
    action: string;
    resource_type: string;
    resource_id: string;
    details_json: string;
    created_at: number;
    actor_email: string | null;
  }>;
}

export interface IntegrityReport {
  checked: number;
  healthy: number;
  repairedFromMirror: number;
  corrupted: number;
  missing: number;
  issues: Array<{ sha256: string; status: string; detail?: string }>;
}

export interface UploadTask {
  id: string;
  name: string;
  relativePath: string;
  totalBytes: number;
  uploadedBytes: number;
  status: 'queued' | 'uploading' | 'done' | 'error';
  error?: string;
  verifiedSha256?: string;
  sourceRemoved?: boolean;
}

export interface FolderTreeItem {
  id: string;
  owner_id: string;
  parent_id: string | null;
  name: string;
  path: string;
}

