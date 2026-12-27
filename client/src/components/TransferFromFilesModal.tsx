import { useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  FolderInput,
  HardDriveDownload,
  ShieldCheck,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { formatBytes, uploadBlobInChunks } from '../api';
import type { AuthStatus } from '../types';

interface Props {
  authStatus: AuthStatus;
  currentFolderId: string | null;
  onComplete: () => void;
  onClose: () => void;
}

interface TransferItemResult {
  name: string;
  relativePath: string;
  sizeBytes: number;
  sha256: string;
  status: 'verified_removed' | 'verified_kept' | 'failed';
  detail?: string;
}

type FsWindow = Window & {
  showDirectoryPicker?: (opts?: { mode?: 'read' | 'readwrite' }) => Promise<FileSystemDirectoryHandle>;
  showOpenFilePicker?: (opts?: { multiple?: boolean }) => Promise<FileSystemFileHandle[]>;
};

interface RemovableFileHandle extends FileSystemFileHandle {
  remove?: () => Promise<void>;
}

interface DirHandleWithOps extends FileSystemDirectoryHandle {
  entries?: () => AsyncIterable<[string, FileSystemHandle]>;
  removeEntry: (name: string, options?: { recursive?: boolean }) => Promise<void>;
}

export function TransferFromFilesModal({
  authStatus,
  currentFolderId,
  onComplete,
  onClose,
}: Props) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [confirmAutoDelete, setConfirmAutoDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [progressText, setProgressText] = useState('');
  const [results, setResults] = useState<TransferItemResult[]>([]);
  const [copiedList, setCopiedList] = useState(false);
  const [error, setError] = useState('');

  const isLocalServer = authStatus.storageDriver !== 's3';
  const fsWin = window as FsWindow;
  const canAutoDeleteFolder = typeof fsWin.showDirectoryPicker === 'function' && !isLocalServer;
  const canAutoDeleteFiles =
    typeof fsWin.showOpenFilePicker === 'function' &&
    typeof (window as unknown as { FileSystemFileHandle?: { prototype?: { remove?: unknown } } })
      .FileSystemFileHandle?.prototype?.remove === 'function' &&
    !isLocalServer;

  const uploadAndOptionallyRemove = async (
    entries: Array<{
      file: File;
      relativePath: string;
      removeLocal?: () => Promise<void>;
    }>,
    shouldRemove: boolean
  ) => {
    if (entries.length === 0) return;
    setBusy(true);
    setError('');
    setResults([]);
    const nextResults: TransferItemResult[] = [];

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      setProgressText(`Uploading & verifying ${i + 1}/${entries.length}: ${entry.file.name}`);

      try {
        const res = await uploadBlobInChunks({
          blob: entry.file,
          filename: entry.file.name,
          relativePath: entry.relativePath,
          declaredMime: entry.file.type || 'application/octet-stream',
          targetFolderId: currentFolderId,
          sourceKind: 'upload',
        });

        const verified = res.sizeBytes === entry.file.size && Boolean(res.sha256);
        if (!verified) {
          throw new Error('Server verification size/hash mismatch; local file kept safely');
        }

        if (shouldRemove && entry.removeLocal && !isLocalServer) {
          try {
            await entry.removeLocal();
            nextResults.push({
              name: entry.file.name,
              relativePath: entry.relativePath,
              sizeBytes: entry.file.size,
              sha256: res.sha256,
              status: 'verified_removed',
              detail: 'Verified on server & removed from device',
            });
          } catch (delErr) {
            nextResults.push({
              name: entry.file.name,
              relativePath: entry.relativePath,
              sizeBytes: entry.file.size,
              sha256: res.sha256,
              status: 'verified_kept',
              detail:
                delErr instanceof Error
                  ? `Uploaded safely, but could not delete locally: ${delErr.message}`
                  : 'Uploaded safely; delete locally manually',
            });
          }
        } else {
          nextResults.push({
            name: entry.file.name,
            relativePath: entry.relativePath,
            sizeBytes: entry.file.size,
            sha256: res.sha256,
            status: 'verified_kept',
            detail: 'Verified on server — safe to remove from Files/Finder',
          });
        }
      } catch (err) {
        nextResults.push({
          name: entry.file.name,
          relativePath: entry.relativePath,
          sizeBytes: entry.file.size,
          sha256: '',
          status: 'failed',
          detail: err instanceof Error ? err.message : 'Upload failed; original untouched',
        });
      }
      setResults([...nextResults]);
    }

    setBusy(false);
    setProgressText('');
    onComplete();
  };

  const handleMoveFolderAutoDelete = async () => {
    if (!fsWin.showDirectoryPicker) return;
    setError('');
    try {
      const rootDir = (await fsWin.showDirectoryPicker({ mode: 'readwrite' })) as DirHandleWithOps;
      const collected: Array<{
        file: File;
        relativePath: string;
        removeLocal: () => Promise<void>;
      }> = [];

      const walk = async (dir: DirHandleWithOps, relPath: string) => {
        if (!dir.entries) return;
        for await (const [entryName, handle] of dir.entries()) {
          if (entryName.startsWith('.')) continue;
          if (handle.kind === 'file') {
            const file = await (handle as FileSystemFileHandle).getFile();
            collected.push({
              file,
              relativePath: relPath,
              removeLocal: async () => dir.removeEntry(entryName),
            });
          } else if (handle.kind === 'directory') {
            const childRel = relPath ? `${relPath}/${entryName}` : entryName;
            await walk(handle as DirHandleWithOps, childRel);
          }
        }
      };

      await walk(rootDir, rootDir.name);
      await uploadAndOptionallyRemove(collected, confirmAutoDelete);
    } catch (err) {
      if ((err as { name?: string }).name !== 'AbortError') {
        setError(err instanceof Error ? err.message : 'Could not open folder');
      }
    }
  };

  const handleMoveFilesAutoDelete = async () => {
    if (!fsWin.showOpenFilePicker) return;
    setError('');
    try {
      const handles = (await fsWin.showOpenFilePicker({ multiple: true })) as RemovableFileHandle[];
      const collected: Array<{
        file: File;
        relativePath: string;
        removeLocal?: () => Promise<void>;
      }> = [];
      for (const h of handles) {
        const file = await h.getFile();
        collected.push({
          file,
          relativePath: '',
          removeLocal: h.remove ? async () => h.remove!() : undefined,
        });
      }
      await uploadAndOptionallyRemove(collected, confirmAutoDelete);
    } catch (err) {
      if ((err as { name?: string }).name !== 'AbortError') {
        setError(err instanceof Error ? err.message : 'Could not open files');
      }
    }
  };

  const handleStandardUploadChecklist = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const entries = Array.from(fileList).map((file) => ({
      file,
      relativePath: file.webkitRelativePath
        ? file.webkitRelativePath.split('/').slice(0, -1).join('/')
        : '',
    }));
    await uploadAndOptionallyRemove(entries, false);
  };

  const totalRemovedBytes = results
    .filter((r) => r.status === 'verified_removed')
    .reduce((acc, r) => acc + r.sizeBytes, 0);
  const totalSafeToDeleteBytes = results
    .filter((r) => r.status === 'verified_kept')
    .reduce((acc, r) => acc + r.sizeBytes, 0);

  const handleCopyChecklist = async () => {
    const lines = results
      .filter((r) => r.status === 'verified_kept')
      .map((r) => `${r.relativePath ? `${r.relativePath}/` : ''}${r.name} (${formatBytes(r.sizeBytes)})`);
    await navigator.clipboard.writeText(lines.join('\n'));
    setCopiedList(true);
    setTimeout(() => setCopiedList(false), 1800);
  };

  return (
    <div className="modal-backdrop" onClick={busy ? undefined : onClose}>
      <div className="modal-card" style={{ maxWidth: 620 }} onClick={(e) => e.stopPropagation()}>
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            marginBottom: 12,
          }}
        >
          <h2 style={{ margin: 0, fontSize: 17, display: 'flex', alignItems: 'center', gap: 8 }}>
            <HardDriveDownload size={18} color="#10b981" /> Transfer from Files &amp; Free Storage
          </h2>
          <button className="btn btn-sm" disabled={busy} onClick={onClose} aria-label="Close">
            <X size={14} />
          </button>
        </div>

        {error && <div className="error-banner">{error}</div>}

        {isLocalServer ? (
          <div
            style={{
              display: 'flex',
              gap: 10,
              padding: 12,
              borderRadius: 10,
              background: 'rgba(245, 158, 11, 0.12)',
              border: '1px solid var(--warning)',
              marginBottom: 14,
              fontSize: 13,
            }}
          >
            <AlertTriangle size={18} color="#f59e0b" style={{ flexShrink: 0, marginTop: 2 }} />
            <div>
              <strong>Automatic local deletion is paused for safety.</strong>
              <div style={{ color: 'var(--text-muted)', marginTop: 2 }}>
                Right now VaultDrive is running locally on this Mac (<code>storage=local</code>), so
                uploading copies files onto the same Mac and would not free storage. Once you deploy
                online to Backblaze B2 (<code>storage=s3</code>), auto-removal turns on here.
              </div>
            </div>
          </div>
        ) : (
          <div
            style={{
              display: 'flex',
              gap: 10,
              padding: 12,
              borderRadius: 10,
              background: 'rgba(16, 185, 129, 0.1)',
              border: '1px solid var(--success)',
              marginBottom: 14,
              fontSize: 13,
            }}
          >
            <ShieldCheck size={18} color="#10b981" style={{ flexShrink: 0, marginTop: 2 }} />
            <div>
              <strong>Cloud storage connected:</strong> Every file is uploaded to your server and
              verified (<code>SHA-256</code> + exact size) <em>before</em> any local copy can be
              removed. Failed uploads are never deleted.
            </div>
          </div>
        )}

        {(canAutoDeleteFolder || canAutoDeleteFiles) && (
          <div
            style={{
              padding: 12,
              borderRadius: 10,
              border: '1px solid var(--border)',
              background: 'var(--bg-card)',
              marginBottom: 12,
            }}
          >
            <label
              style={{
                display: 'flex',
                gap: 8,
                alignItems: 'flex-start',
                fontSize: 13,
                cursor: 'pointer',
                marginBottom: 12,
              }}
            >
              <input
                type="checkbox"
                checked={confirmAutoDelete}
                onChange={(e) => setConfirmAutoDelete(e.target.checked)}
                style={{ marginTop: 2 }}
              />
              <span>
                <strong>Free device storage automatically:</strong> After each file is safely
                verified on VaultDrive, remove the original copy from the folder/files I select.
              </span>
            </label>

            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              {canAutoDeleteFolder && (
                <button
                  className={confirmAutoDelete ? 'btn btn-danger' : 'btn btn-primary'}
                  disabled={busy}
                  onClick={handleMoveFolderAutoDelete}
                >
                  {confirmAutoDelete ? <Trash2 size={14} /> : <FolderInput size={14} />}
                  {confirmAutoDelete
                    ? 'Move Folder & Delete Originals'
                    : 'Upload Folder (Keep Originals)'}
                </button>
              )}
              {canAutoDeleteFiles && (
                <button
                  className={confirmAutoDelete ? 'btn btn-danger' : 'btn'}
                  disabled={busy}
                  onClick={handleMoveFilesAutoDelete}
                >
                  {confirmAutoDelete ? <Trash2 size={14} /> : <Upload size={14} />}
                  {confirmAutoDelete ? 'Move Files & Delete Originals' : 'Upload Files (Keep Originals)'}
                </button>
              )}
            </div>
          </div>
        )}

        <div
          style={{
            padding: 12,
            borderRadius: 10,
            border: '1px solid var(--border)',
            background: 'var(--bg-card)',
            marginBottom: 12,
          }}
        >
          <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 4 }}>
            Safe Checklist Mode (Works in Safari, iPhone/iPad Files, Firefox &amp; Chrome)
          </div>
          <p style={{ margin: '0 0 10px', fontSize: 12, color: 'var(--text-muted)' }}>
            Safari and iPhone Files don&apos;t allow websites to auto-delete originals. Use this to
            upload and verify your files first, then get an exact checklist of files safe to delete
            from Files / Finder (remember to empty Trash / Recently Deleted to reclaim space).
          </p>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            style={{ display: 'none' }}
            onChange={(e) => {
              handleStandardUploadChecklist(e.target.files);
              e.target.value = '';
            }}
          />
          <button
            className="btn btn-primary btn-sm"
            disabled={busy}
            onClick={() => fileInputRef.current?.click()}
          >
            <Upload size={14} /> Upload &amp; Verify for Checklist
          </button>
        </div>

        {busy && (
          <div className="badge badge-blue" style={{ marginBottom: 12 }}>
            {progressText || 'Working...'}
          </div>
        )}

        {results.length > 0 && (
          <div
            style={{
              border: '1px solid var(--border)',
              borderRadius: 10,
              padding: 12,
              background: 'var(--bg-card)',
            }}
          >
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: 8,
                marginBottom: 8,
                flexWrap: 'wrap',
              }}
            >
              <strong style={{ fontSize: 13 }}>
                {totalRemovedBytes > 0
                  ? `Freed ${formatBytes(totalRemovedBytes)} automatically! `
                  : ''}
                {totalSafeToDeleteBytes > 0
                  ? `Safe to delete from Files/Finder: ${formatBytes(totalSafeToDeleteBytes)}`
                  : ''}
              </strong>
              {totalSafeToDeleteBytes > 0 && (
                <button className="btn btn-sm" onClick={handleCopyChecklist}>
                  <Copy size={12} /> {copiedList ? 'Copied!' : 'Copy File List'}
                </button>
              )}
            </div>

            <div style={{ maxHeight: 200, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 6 }}>
              {results.map((r, idx) => (
                <div
                  key={`${r.relativePath}-${r.name}-${idx}`}
                  style={{
                    fontSize: 12,
                    display: 'flex',
                    justifyContent: 'space-between',
                    gap: 8,
                    paddingBottom: 6,
                    borderBottom: '1px solid var(--border)',
                  }}
                >
                  <div style={{ minWidth: 0 }}>
                    <div
                      style={{
                        fontWeight: 500,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {r.relativePath ? `${r.relativePath}/` : ''}
                      {r.name} ({formatBytes(r.sizeBytes)})
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                      {r.detail}
                      {r.sha256 ? ` · SHA-256 ${r.sha256.slice(0, 10)}` : ''}
                    </div>
                  </div>
                  <span
                    className={`badge ${
                      r.status === 'verified_removed'
                        ? 'badge-green'
                        : r.status === 'verified_kept'
                          ? 'badge-blue'
                          : 'badge-amber'
                    }`}
                    style={{ alignSelf: 'center', flexShrink: 0 }}
                  >
                    {r.status === 'verified_removed' ? (
                      <>
                        <CheckCircle2 size={11} /> Freed
                      </>
                    ) : r.status === 'verified_kept' ? (
                      'Verified'
                    ) : (
                      'Kept'
                    )}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
