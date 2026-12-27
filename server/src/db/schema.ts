import { PostgresVaultDatabase, SqliteVaultDatabase, type VaultDatabase } from './database.js';

export type { DbQueryRunner, VaultDatabase } from './database.js';

async function ensureSqliteColumn(
  db: VaultDatabase,
  tableName: string,
  columnName: string,
  columnDef: string
): Promise<void> {
  const columns = await db.all<{ name: string }>(`PRAGMA table_info(${tableName})`);
  if (!columns.some((c) => c.name === columnName)) {
    await db.execRaw(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnDef}`);
  }
}

function buildSchemaSql(intType: 'INTEGER' | 'BIGINT'): string {
  return `
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
      totp_secret_enc TEXT,
      totp_enabled ${intType} NOT NULL DEFAULT 0,
      recovery_codes_json TEXT NOT NULL DEFAULT '[]',
      created_at ${intType} NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at ${intType} NOT NULL,
      user_agent TEXT NOT NULL DEFAULT '',
      created_at ${intType} NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

    CREATE TABLE IF NOT EXISTS mfa_challenges (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at ${intType} NOT NULL,
      created_at ${intType} NOT NULL
    );

    CREATE TABLE IF NOT EXISTS invites (
      id TEXT PRIMARY KEY,
      code_hash TEXT NOT NULL UNIQUE,
      email TEXT,
      created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at ${intType} NOT NULL,
      used_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      used_at ${intType},
      created_at ${intType} NOT NULL
    );

    CREATE TABLE IF NOT EXISTS folders (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      parent_id TEXT REFERENCES folders(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      created_at ${intType} NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_folders_parent ON folders(parent_id);
    CREATE INDEX IF NOT EXISTS idx_folders_owner ON folders(owner_id);

    CREATE TABLE IF NOT EXISTS blobs (
      sha256 TEXT PRIMARY KEY,
      storage_driver TEXT NOT NULL CHECK (storage_driver IN ('local', 's3')),
      storage_key TEXT NOT NULL,
      size_bytes ${intType} NOT NULL,
      stored_bytes ${intType} NOT NULL DEFAULT 0,
      encoding TEXT NOT NULL DEFAULT 'none' CHECK (encoding IN ('none', 'zstd')),
      encrypted ${intType} NOT NULL DEFAULT 0,
      salt_hex TEXT NOT NULL DEFAULT '',
      mirrored ${intType} NOT NULL DEFAULT 0,
      ref_count ${intType} NOT NULL DEFAULT 0,
      created_at ${intType} NOT NULL
    );

    CREATE TABLE IF NOT EXISTS files (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      folder_id TEXT REFERENCES folders(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      current_version_id TEXT,
      created_at ${intType} NOT NULL,
      updated_at ${intType} NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_files_folder ON files(folder_id);
    CREATE INDEX IF NOT EXISTS idx_files_owner ON files(owner_id);

    CREATE TABLE IF NOT EXISTS file_versions (
      id TEXT PRIMARY KEY,
      file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
      version_number ${intType} NOT NULL,
      blob_hash TEXT NOT NULL REFERENCES blobs(sha256),
      size_bytes ${intType} NOT NULL,
      declared_mime TEXT NOT NULL,
      detected_mime TEXT NOT NULL,
      uploaded_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      note TEXT NOT NULL DEFAULT '',
      source_kind TEXT NOT NULL DEFAULT 'upload' CHECK (source_kind IN ('upload', 'in_site_edit', 'browser_upload', 'restore')),
      created_at ${intType} NOT NULL,
      UNIQUE(file_id, version_number)
    );
    CREATE INDEX IF NOT EXISTS idx_versions_file ON file_versions(file_id);

    CREATE TABLE IF NOT EXISTS annotations (
      id TEXT PRIMARY KEY,
      file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
      version_id TEXT NOT NULL REFERENCES file_versions(id) ON DELETE CASCADE,
      author_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('comment', 'pdf_overlay', 'image_overlay', 'timestamp_note')),
      anchor_label TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL DEFAULT '',
      payload_json TEXT NOT NULL DEFAULT '{}',
      created_at ${intType} NOT NULL,
      updated_at ${intType} NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_annotations_file ON annotations(file_id);

    CREATE TABLE IF NOT EXISTS shares (
      id TEXT PRIMARY KEY,
      resource_type TEXT NOT NULL CHECK (resource_type IN ('folder', 'file')),
      resource_id TEXT NOT NULL,
      target_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      permission TEXT NOT NULL CHECK (permission IN ('view', 'annotate', 'edit')),
      granted_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at ${intType} NOT NULL,
      UNIQUE(resource_type, resource_id, target_user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_shares_target ON shares(target_user_id);
    CREATE INDEX IF NOT EXISTS idx_shares_resource ON shares(resource_type, resource_id);

    CREATE TABLE IF NOT EXISTS upload_sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      target_folder_id TEXT REFERENCES folders(id) ON DELETE CASCADE,
      target_file_id TEXT REFERENCES files(id) ON DELETE CASCADE,
      relative_path TEXT NOT NULL DEFAULT '',
      filename TEXT NOT NULL,
      declared_mime TEXT NOT NULL,
      total_bytes ${intType} NOT NULL,
      received_bytes ${intType} NOT NULL DEFAULT 0,
      chunk_count ${intType} NOT NULL DEFAULT 0,
      temp_path TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      source_kind TEXT NOT NULL DEFAULT 'upload',
      s3_upload_id TEXT,
      s3_key TEXT,
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'completed', 'aborted')),
      expires_at ${intType} NOT NULL,
      created_at ${intType} NOT NULL
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id TEXT PRIMARY KEY,
      actor_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      action TEXT NOT NULL,
      resource_type TEXT NOT NULL,
      resource_id TEXT NOT NULL,
      details_json TEXT NOT NULL DEFAULT '{}',
      created_at ${intType} NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_audit_resource ON audit_logs(resource_type, resource_id);
  `;
}

export async function openDatabase(target: {
  databaseUrl?: string;
  sqlitePath?: string;
}): Promise<VaultDatabase> {
  if (target.databaseUrl) {
    const db = new PostgresVaultDatabase(target.databaseUrl);
    await db.execRaw(buildSchemaSql('BIGINT'));
    return db;
  }

  const db = new SqliteVaultDatabase(target.sqlitePath || ':memory:');
  await db.execRaw(buildSchemaSql('INTEGER'));

  await ensureSqliteColumn(db, 'users', 'totp_secret_enc', 'TEXT');
  await ensureSqliteColumn(db, 'users', 'totp_enabled', 'INTEGER NOT NULL DEFAULT 0');
  await ensureSqliteColumn(db, 'users', 'recovery_codes_json', "TEXT NOT NULL DEFAULT '[]'");

  await ensureSqliteColumn(db, 'blobs', 'stored_bytes', 'INTEGER NOT NULL DEFAULT 0');
  await ensureSqliteColumn(db, 'blobs', 'encoding', "TEXT NOT NULL DEFAULT 'none'");
  await ensureSqliteColumn(db, 'blobs', 'encrypted', 'INTEGER NOT NULL DEFAULT 0');
  await ensureSqliteColumn(db, 'blobs', 'salt_hex', "TEXT NOT NULL DEFAULT ''");
  await ensureSqliteColumn(db, 'blobs', 'mirrored', 'INTEGER NOT NULL DEFAULT 0');

  return db;
}
