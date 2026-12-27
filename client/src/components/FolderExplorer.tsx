import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  ArrowUpDown,
  ChevronRight,
  ExternalLink,
  File as FileIcon,
  Folder,
  FolderInput,
  FolderPlus,
  FolderUp,
  HardDrive,
  HardDriveDownload,
  Home,
  KeyRound,
  LogOut,
  Share2,
  Shield,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
  Users,
} from 'lucide-react';
import {
  api,
  collectDroppedEntries,
  formatBytes,
  inlineFileUrl,
  uploadBlobInChunks,
} from '../api';
import type {
  AuthStatus,
  AuthUser,
  FileItem,
  FolderItem,
  PermissionLevel,
  StorageStats,
  UploadTask,
} from '../types';
import type { ResolvedTheme, ThemePreference } from '../theme';
import { ShareModal } from './ShareModal';
import { InviteModal } from './InviteModal';
import { FileStudioModal } from './FileStudioModal';
import { SecuritySettingsModal } from './SecuritySettingsModal';
import { AdminHealthModal } from './AdminHealthModal';
import { ThemeSwitcher } from './ThemeSwitcher';
import { MoveToFolderModal } from './MoveToFolderModal';
import { TransferFromFilesModal } from './TransferFromFilesModal';

type SortOption =
  | 'name_asc'
  | 'name_desc'
  | 'size_desc'
  | 'size_asc'
  | 'date_desc'
  | 'date_asc'
  | 'type';

interface Props {
  user: AuthUser;
  authStatus: AuthStatus;
  themePreference: ThemePreference;
  resolvedTheme: ResolvedTheme;
  onThemeChange: (next: ThemePreference) => void;
  onUserUpdated: () => void;
  onLogout: () => void;
}

export function FolderExplorer({
  user,
  authStatus,
  themePreference,
  resolvedTheme,
  onThemeChange,
  onUserUpdated,
  onLogout,
}: Props) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);

  const [section, setSection] = useState<'my' | 'shared'>('my');
  const [currentFolderId, setCurrentFolderId] = useState<string | null>(null);
  const [breadcrumbs, setBreadcrumbs] = useState<Array<{ id: string; name: string }>>([]);
  const [currentPerm, setCurrentPerm] = useState<PermissionLevel>('owner');

  const [folders, setFolders] = useState<FolderItem[]>([]);
  const [files, setFiles] = useState<FileItem[]>([]);
  const [storageStats, setStorageStats] = useState<StorageStats | null>(null);

  const [uploadTasks, setUploadTasks] = useState<UploadTask[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const [dragOverFolderId, setDragOverFolderId] = useState<string | null>(null);
  const [newFolderName, setNewFolderName] = useState('');
  const [showNewFolder, setShowNewFolder] = useState(false);

  const [sortBy, setSortBy] = useState<SortOption>('name_asc');
  const [selectedFileIds, setSelectedFileIds] = useState<string[]>([]);
  const [selectedFolderIds, setSelectedFolderIds] = useState<string[]>([]);
  const [moveTarget, setMoveTarget] = useState<{
    fileIds: string[];
    folderIds: string[];
    label: string;
  } | null>(null);
  const [showTransferModal, setShowTransferModal] = useState(false);
  const [sorting, setSorting] = useState(false);

  const [activeFileId, setActiveFileId] = useState<string | null>(null);
  const [shareTarget, setShareTarget] = useState<{
    type: 'folder' | 'file';
    id: string;
    name: string;
  } | null>(null);
  const [showInvites, setShowInvites] = useState(false);
  const [showSecurity, setShowSecurity] = useState(false);
  const [showHealth, setShowHealth] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const refreshView = async () => {
    setError('');
    try {
      if (currentFolderId) {
        const res = await api.getFolderContents(currentFolderId);
        setFolders(res.folders);
        setFiles(res.files);
        setBreadcrumbs(res.breadcrumbs);
        setCurrentPerm(res.permission);
        const overview = await api.getVaultOverview();
        setStorageStats(overview.storageStats);
      } else {
        const overview = await api.getVaultOverview();
        setStorageStats(overview.storageStats);
        setBreadcrumbs([]);
        if (section === 'my') {
          setFolders(overview.rootFolders);
          setFiles(overview.rootFiles);
          setCurrentPerm('owner');
        } else {
          setFolders(overview.sharedFolders);
          setFiles(overview.sharedFiles);
          setCurrentPerm('view');
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load vault');
    }
  };

  useEffect(() => {
    setSelectedFileIds([]);
    setSelectedFolderIds([]);
    setNotice('');
    refreshView();
  }, [section, currentFolderId]);

  const sortedFolders = useMemo(() => {
    const copy = [...folders];
    copy.sort((a, b) =>
      sortBy === 'name_desc'
        ? b.name.localeCompare(a.name)
        : sortBy === 'date_desc'
          ? b.created_at - a.created_at
          : sortBy === 'date_asc'
            ? a.created_at - b.created_at
            : a.name.localeCompare(b.name)
    );
    return copy;
  }, [folders, sortBy]);

  const sortedFiles = useMemo(() => {
    const copy = [...files];
    copy.sort((a, b) => {
      switch (sortBy) {
        case 'name_desc':
          return b.name.localeCompare(a.name);
        case 'size_desc':
          return b.size_bytes - a.size_bytes;
        case 'size_asc':
          return a.size_bytes - b.size_bytes;
        case 'date_desc':
          return b.updated_at - a.updated_at;
        case 'date_asc':
          return a.updated_at - b.updated_at;
        case 'type': {
          const extA = a.name.includes('.') ? a.name.split('.').pop()!.toLowerCase() : '';
          const extB = b.name.includes('.') ? b.name.split('.').pop()!.toLowerCase() : '';
          return extA.localeCompare(extB) || a.name.localeCompare(b.name);
        }
        default:
          return a.name.localeCompare(b.name);
      }
    });
    return copy;
  }, [files, sortBy]);

  const enqueueUploads = async (items: Array<{ file: File; relativePath: string }>) => {
    if (items.length === 0) return;

    const targetFolderId = currentFolderId;
    const tasks: UploadTask[] = items.map((item) => ({
      id: crypto.randomUUID(),
      name: item.file.name,
      relativePath: item.relativePath,
      totalBytes: item.file.size,
      uploadedBytes: 0,
      status: 'queued',
    }));

    setUploadTasks((prev) => [...tasks, ...prev].slice(0, 40));

    for (let i = 0; i < items.length; i++) {
      const { file, relativePath } = items[i];
      const task = tasks[i];

      setUploadTasks((prev) =>
        prev.map((t) => (t.id === task.id ? { ...t, status: 'uploading' } : t))
      );

      try {
        await uploadBlobInChunks({
          blob: file,
          filename: file.name,
          relativePath,
          declaredMime: file.type || 'application/octet-stream',
          targetFolderId,
          sourceKind: 'upload',
          onProgress: (uploadedBytes) => {
            setUploadTasks((prev) =>
              prev.map((t) => (t.id === task.id ? { ...t, uploadedBytes } : t))
            );
          },
        });

        setUploadTasks((prev) =>
          prev.map((t) =>
            t.id === task.id ? { ...t, uploadedBytes: t.totalBytes, status: 'done' } : t
          )
        );
      } catch (err) {
        setUploadTasks((prev) =>
          prev.map((t) =>
            t.id === task.id
              ? {
                  ...t,
                  status: 'error',
                  error: err instanceof Error ? err.message : 'Upload error',
                }
              : t
          )
        );
      }
    }

    await refreshView();
  };

  const handleFileInput = async (filesList: FileList | null) => {
    if (!filesList) return;
    const items = Array.from(filesList).map((file) => {
      const rel = file.webkitRelativePath
        ? file.webkitRelativePath.split('/').slice(0, -1).join('/')
        : '';
      return { file, relativePath: rel };
    });
    await enqueueUploads(items);
  };

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    setDragOverFolderId(null);
    if (e.dataTransfer.types.includes('application/x-vaultdrive-item')) {
      return;
    }
    if (section === 'shared' && !currentFolderId) {
      setError('Open a shared folder with Edit permission or switch to My Vault to upload.');
      return;
    }
    const items = await collectDroppedEntries(e.dataTransfer);
    await enqueueUploads(items);
  };

  const handleDropIntoFolder = async (e: React.DragEvent, targetFolderId: string | null) => {
    if (!e.dataTransfer.types.includes('application/x-vaultdrive-item')) return;
    e.preventDefault();
    e.stopPropagation();
    setDragOver(false);
    setDragOverFolderId(null);
    try {
      const raw = e.dataTransfer.getData('application/x-vaultdrive-item');
      const parsed = JSON.parse(raw) as { type: 'file' | 'folder'; id: string; name: string };
      if (parsed.type === 'folder' && parsed.id === targetFolderId) return;
      await api.moveItems({
        fileIds: parsed.type === 'file' ? [parsed.id] : [],
        folderIds: parsed.type === 'folder' ? [parsed.id] : [],
        targetFolderId,
      });
      setNotice(`Moved "${parsed.name}" cleanly.`);
      await refreshView();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to move item');
    }
  };

  const handleAutoSort = async () => {
    if (files.length === 0) return;
    if (
      !window.confirm(
        `Sort all ${files.length} file(s) in this folder into category folders (Documents, Images, Videos, Audio, Spreadsheets, Code & Text, Archives, Other)?`
      )
    ) {
      return;
    }
    setSorting(true);
    setError('');
    setNotice('');
    try {
      const res = await api.autoSortFolder(currentFolderId);
      setNotice(
        `Sorted ${res.moved} file(s) into folders` +
          (res.foldersCreated > 0 ? ` (created ${res.foldersCreated} new folder(s))` : '') +
          (res.skipped > 0 ? `, skipped ${res.skipped} duplicate filename(s)` : '') +
          '.'
      );
      setSelectedFileIds([]);
      setSelectedFolderIds([]);
      await refreshView();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Auto-sort failed');
    } finally {
      setSorting(false);
    }
  };

  const toggleFileSelect = (id: string) => {
    setSelectedFileIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const toggleFolderSelect = (id: string) => {
    setSelectedFolderIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const totalSelected = selectedFileIds.length + selectedFolderIds.length;

  const handleCreateFolder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newFolderName.trim()) return;
    try {
      await api.createFolder(newFolderName.trim(), currentFolderId);
      setNewFolderName('');
      setShowNewFolder(false);
      await refreshView();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create folder');
    }
  };

  const formatFreedNote = (freedBytes?: number) =>
    freedBytes && freedBytes > 0
      ? `Freed ${formatBytes(freedBytes)} from VaultDrive storage.`
      : 'Removed from VaultDrive (underlying data kept only if another file/version still shares it).';

  const handleDeleteFolder = async (folderId: string, name: string) => {
    if (
      !window.confirm(
        `Remove folder "${name}" and all nested items from VaultDrive storage?\n\nYour original files in Finder / Files app are NOT touched.`
      )
    ) {
      return;
    }
    try {
      const res = await api.deleteFolder(folderId);
      setNotice(`Removed folder "${name}". ${formatFreedNote(res.freedBytes)}`);
      setSelectedFolderIds((prev) => prev.filter((id) => id !== folderId));
      await refreshView();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to remove folder from storage');
    }
  };

  const handleDeleteFile = async (fileId: string, name: string) => {
    if (
      !window.confirm(
        `Remove "${name}" and its version history from VaultDrive storage?\n\nYour original copy in Finder / Files app is NOT touched.`
      )
    ) {
      return;
    }
    try {
      const res = await api.deleteFile(fileId);
      setNotice(`Removed "${name}". ${formatFreedNote(res.freedBytes)}`);
      setSelectedFileIds((prev) => prev.filter((id) => id !== fileId));
      await refreshView();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to remove file from storage');
    }
  };

  const handleRemoveSelected = async () => {
    if (totalSelected === 0) return;
    if (
      !window.confirm(
        `Remove ${totalSelected} selected item(s) permanently from VaultDrive storage?\n\nYour original copies in Finder / Files app are NOT touched.`
      )
    ) {
      return;
    }
    setError('');
    setNotice('');
    try {
      const res = await api.removeFromStorage({
        fileIds: selectedFileIds,
        folderIds: selectedFolderIds,
      });
      setSelectedFileIds([]);
      setSelectedFolderIds([]);
      setNotice(
        `Removed ${res.removedFiles} file(s) and ${res.removedFolders} folder(s). ${formatFreedNote(res.freedBytes)}`
      );
      await refreshView();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to remove selected items from storage');
    }
  };

  const canUploadHere =
    section === 'my' || (currentFolderId !== null && (currentPerm === 'edit' || currentPerm === 'owner'));

  const dedupPct =
    storageStats && storageStats.logicalBytes > 0
      ? Math.round((storageStats.savedBytes / storageStats.logicalBytes) * 100)
      : 0;

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand-row">
          <ShieldCheck size={22} color="#3b82f6" />
          <span>VaultDrive</span>
        </div>

        <div className="nav-section">
          <button
            className={`nav-btn ${section === 'my' && !currentFolderId ? 'active' : ''}`}
            onClick={() => {
              setSection('my');
              setCurrentFolderId(null);
            }}
          >
            <Home size={16} /> My Vault
          </button>
          <button
            className={`nav-btn ${section === 'shared' && !currentFolderId ? 'active' : ''}`}
            onClick={() => {
              setSection('shared');
              setCurrentFolderId(null);
            }}
          >
            <Users size={16} /> Shared With Me
          </button>
          <button className="nav-btn" onClick={() => setShowSecurity(true)}>
            <Shield size={16} /> Security &amp; 2FA
            {user.totpEnabled && (
              <span className="badge badge-green" style={{ marginLeft: 'auto' }}>
                2FA
              </span>
            )}
          </button>
          {user.role === 'admin' && (
            <>
              <button className="nav-btn" onClick={() => setShowInvites(true)}>
                <KeyRound size={16} /> Invite Collaborators
              </button>
              <button className="nav-btn" onClick={() => setShowHealth(true)}>
                <Activity size={16} /> Vault Health &amp; Backups
              </button>
            </>
          )}
        </div>

        {storageStats && (
          <div className="storage-panel">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, fontWeight: 600 }}>
              <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <HardDrive size={14} color="#10b981" />
                <span>
                  {authStatus.storageDriver === 's3' ? 'S3 / R2 Object Store' : 'Encrypted Disk CAS'}
                </span>
              </span>
              {storageStats.usedPercent !== null && storageStats.usedPercent !== undefined && (
                <span
                  className={`badge ${
                    storageStats.usedPercent >= 90
                      ? 'badge-amber'
                      : storageStats.usedPercent >= 75
                        ? 'badge-amber'
                        : 'badge-green'
                  }`}
                >
                  {storageStats.usedPercent.toFixed(storageStats.usedPercent >= 10 ? 0 : 1)}% used
                </span>
              )}
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 6 }}>
              {authStatus.encryptionEnabled && <span className="badge badge-green">AES-256-GCM</span>}
              {authStatus.compressionEnabled && <span className="badge badge-blue">Zstd</span>}
              {authStatus.hasMirror && <span className="badge badge-amber">Mirrored</span>}
            </div>

            <div style={{ marginTop: 10 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
                <span style={{ color: 'var(--text-muted)' }}>Used of Limit</span>
                <strong style={{ color: 'var(--text)' }}>
                  {formatBytes(storageStats.storedBytes ?? storageStats.deduplicatedBytes)} /{' '}
                  {storageStats.effectiveLimitBytes !== null &&
                  storageStats.effectiveLimitBytes !== undefined
                    ? formatBytes(storageStats.effectiveLimitBytes)
                    : 'Unlimited'}
                </strong>
              </div>
              <div className="storage-bar">
                <div
                  className="storage-bar-fill"
                  style={{
                    width:
                      storageStats.usedPercent !== null && storageStats.usedPercent !== undefined
                        ? `${Math.min(100, Math.max(storageStats.deduplicatedBytes > 0 ? 3 : 0, storageStats.usedPercent))}%`
                        : '12%',
                    background:
                      (storageStats.usedPercent ?? 0) >= 90
                        ? '#ef4444'
                        : (storageStats.usedPercent ?? 0) >= 75
                          ? '#f59e0b'
                          : undefined,
                  }}
                />
              </div>
              {storageStats.remainingBytes !== null && storageStats.remainingBytes !== undefined && (
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: 'var(--text-muted)' }}>
                  <span>Remaining Available:</span>
                  <strong style={{ color: 'var(--success-text)' }}>{formatBytes(storageStats.remainingBytes)}</strong>
                </div>
              )}
            </div>

            {storageStats.diskTotalBytes !== null &&
              storageStats.diskTotalBytes !== undefined &&
              storageStats.diskUsedBytes !== null &&
              storageStats.diskUsedBytes !== undefined &&
              storageStats.diskFreeBytes !== null &&
              storageStats.diskFreeBytes !== undefined && (
                <div style={{ marginTop: 8, paddingTop: 8, borderTop: '1px solid var(--border)', fontSize: 11, color: 'var(--text-muted)' }}>
                  Host Disk: <strong>{formatBytes(storageStats.diskUsedBytes)}</strong> /{' '}
                  {formatBytes(storageStats.diskTotalBytes)} used ({formatBytes(storageStats.diskFreeBytes)} free)
                </div>
              )}

            <div style={{ marginTop: 8, paddingTop: 8, borderTop: '1px solid var(--border)', fontSize: 11, color: 'var(--text-muted)' }}>
              Logical: <strong style={{ color: 'var(--text)' }}>{formatBytes(storageStats.logicalBytes)}</strong> ·{' '}
              Stored: <strong style={{ color: 'var(--success-text)' }}>{formatBytes(storageStats.deduplicatedBytes)}</strong>
              <br />
              {storageStats.totalFiles} files · {storageStats.totalVersions} versions · Saved{' '}
              {formatBytes(storageStats.savedBytes)} ({dedupPct}%)
            </div>
          </div>
        )}

        <ThemeSwitcher preference={themePreference} onChange={onThemeChange} />

        <div
          style={{
            paddingTop: 12,
            borderTop: '1px solid var(--border)',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 8,
          }}
        >
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 13, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {user.name}
            </div>
            <div style={{ fontSize: 11, color: 'var(--text-muted)', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {user.email}
            </div>
          </div>
          <button className="btn btn-sm" onClick={onLogout} title="Sign out">
            <LogOut size={14} />
          </button>
        </div>
      </aside>

      <main
        className="main-area"
        onDragOver={(e) => {
          e.preventDefault();
          if (!e.dataTransfer.types.includes('application/x-vaultdrive-item')) {
            setDragOver(true);
          }
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={handleDrop}
      >
        <header className="topbar">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <h2 style={{ margin: 0, fontSize: 18 }}>
              {currentFolderId
                ? breadcrumbs[breadcrumbs.length - 1]?.name || 'Folder'
                : section === 'my'
                  ? 'My Vault'
                  : 'Shared With Me'}
            </h2>
            {currentFolderId && <span className="badge badge-blue">{currentPerm}</span>}
            {storageStats && (
              <span className="badge" title="Actual stored bytes vs Vault capacity limit">
                Storage:{' '}
                <strong style={{ color: 'var(--text)' }}>
                  {formatBytes(storageStats.storedBytes ?? storageStats.deduplicatedBytes)}
                </strong>{' '}
                /{' '}
                {storageStats.effectiveLimitBytes !== null &&
                storageStats.effectiveLimitBytes !== undefined
                  ? `${formatBytes(storageStats.effectiveLimitBytes)} (${(storageStats.usedPercent ?? 0).toFixed((storageStats.usedPercent ?? 0) >= 10 ? 0 : 1)}%)`
                  : 'Unlimited'}
              </span>
            )}
          </div>

          {canUploadHere && (
            <div className="toolbar-actions" style={{ flexWrap: 'wrap' }}>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                style={{ display: 'none' }}
                onChange={(e) => {
                  handleFileInput(e.target.files);
                  e.target.value = '';
                }}
              />
              <input
                ref={folderInputRef}
                type="file"
                // @ts-expect-error non-standard folder selection attribute
                webkitdirectory=""
                directory=""
                multiple
                style={{ display: 'none' }}
                onChange={(e) => {
                  handleFileInput(e.target.files);
                  e.target.value = '';
                }}
              />

              <button className="btn" onClick={() => setShowNewFolder((v) => !v)}>
                <FolderPlus size={15} /> New Folder
              </button>
              <button className="btn" onClick={() => folderInputRef.current?.click()}>
                <FolderUp size={15} /> Upload Folder
              </button>
              <button className="btn" onClick={() => setShowTransferModal(true)}>
                <HardDriveDownload size={15} /> Transfer &amp; Free Space
              </button>
              <button className="btn btn-primary" onClick={() => fileInputRef.current?.click()}>
                <Upload size={15} /> Upload Files
              </button>
            </div>
          )}
        </header>

        <div className="content-area">
          {error && <div className="error-banner">{error}</div>}
          {notice && <div className="success-banner">{notice}</div>}

          {dragOver && canUploadHere && (
            <div className="drop-overlay">
              Drop files or entire nested folders here to stream them safely into your vault
            </div>
          )}

          {showNewFolder && canUploadHere && (
            <form
              onSubmit={handleCreateFolder}
              style={{ display: 'flex', gap: 8, marginBottom: 14, maxWidth: 420 }}
            >
              <input
                className="input"
                placeholder="Folder name..."
                value={newFolderName}
                onChange={(e) => setNewFolderName(e.target.value)}
                autoFocus
              />
              <button className="btn btn-primary" type="submit">
                Create
              </button>
              <button className="btn" type="button" onClick={() => setShowNewFolder(false)}>
                Cancel
              </button>
            </form>
          )}

          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 12,
              flexWrap: 'wrap',
              marginBottom: 14,
            }}
          >
            <div className="breadcrumbs" style={{ marginBottom: 0 }}>
              <button
                className="crumb-btn"
                onClick={() => setCurrentFolderId(null)}
                onDragOver={(e) => {
                  if (e.dataTransfer.types.includes('application/x-vaultdrive-item')) {
                    e.preventDefault();
                    setDragOverFolderId('__root__');
                  }
                }}
                onDragLeave={() => setDragOverFolderId(null)}
                onDrop={(e) => handleDropIntoFolder(e, null)}
                style={
                  dragOverFolderId === '__root__'
                    ? { outline: '2px dashed var(--accent)', borderRadius: 6 }
                    : undefined
                }
              >
                {section === 'my' ? 'My Vault' : 'Shared With Me'}
              </button>
              {breadcrumbs.map((crumb) => (
                <React.Fragment key={crumb.id}>
                  <ChevronRight size={14} />
                  <button
                    className="crumb-btn"
                    onClick={() => setCurrentFolderId(crumb.id)}
                    onDragOver={(e) => {
                      if (e.dataTransfer.types.includes('application/x-vaultdrive-item')) {
                        e.preventDefault();
                        setDragOverFolderId(crumb.id);
                      }
                    }}
                    onDragLeave={() => setDragOverFolderId(null)}
                    onDrop={(e) => handleDropIntoFolder(e, crumb.id)}
                    style={
                      dragOverFolderId === crumb.id
                        ? { outline: '2px dashed var(--accent)', borderRadius: 6 }
                        : undefined
                    }
                  >
                    {crumb.name}
                  </button>
                </React.Fragment>
              ))}
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              {totalSelected > 0 && (
                <>
                  <button
                    className="btn btn-sm btn-primary"
                    onClick={() =>
                      setMoveTarget({
                        fileIds: selectedFileIds,
                        folderIds: selectedFolderIds,
                        label: `${totalSelected} selected item(s)`,
                      })
                    }
                  >
                    <FolderInput size={13} /> Move Selected ({totalSelected})
                  </button>
                  <button
                    className="btn btn-sm btn-danger"
                    onClick={handleRemoveSelected}
                    title="Permanently remove selected items from VaultDrive storage (does not touch your Mac/Files app)"
                  >
                    <Trash2 size={13} /> Remove from Storage ({totalSelected})
                  </button>
                </>
              )}
              {canUploadHere && files.length > 0 && (
                <button
                  className="btn btn-sm"
                  disabled={sorting}
                  onClick={handleAutoSort}
                  title="Automatically organize files in this folder into Documents, Images, Videos, Audio, Spreadsheets, Code & Text, Archives, and Other"
                >
                  <Sparkles size={13} /> {sorting ? 'Sorting...' : 'Auto-Sort into Folders'}
                </button>
              )}
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--text-muted)' }}>
                <ArrowUpDown size={13} />
                <select
                  className="input"
                  value={sortBy}
                  onChange={(e) => setSortBy(e.target.value as SortOption)}
                  style={{ width: 'auto', padding: '5px 8px', fontSize: 12 }}
                  aria-label="Sort items"
                >
                  <option value="name_asc">Name (A–Z)</option>
                  <option value="name_desc">Name (Z–A)</option>
                  <option value="date_desc">Newest First</option>
                  <option value="date_asc">Oldest First</option>
                  <option value="size_desc">Largest First</option>
                  <option value="size_asc">Smallest First</option>
                  <option value="type">File Type</option>
                </select>
              </label>
            </div>
          </div>

          {folders.length === 0 && files.length === 0 ? (
            <div
              style={{
                border: '1px dashed var(--border)',
                borderRadius: 12,
                padding: 40,
                textAlign: 'center',
                color: 'var(--text-muted)',
              }}
            >
              {section === 'shared' && !currentFolderId
                ? 'Nothing has been shared with your account yet.'
                : 'This folder is empty. Drag & drop files or entire folders here, or use Upload / Transfer above.'}
            </div>
          ) : (
            <table className="item-table">
              <thead>
                <tr>
                  <th style={{ width: 34 }}>
                    {canUploadHere && (
                      <input
                        type="checkbox"
                        aria-label="Select all"
                        checked={
                          folders.length + files.length > 0 &&
                          totalSelected ===
                            folders.filter((f) => f.owner_id === user.id || currentPerm === 'edit').length +
                              files.filter(
                                (f) =>
                                  f.owner_id === user.id ||
                                  f.permission === 'edit' ||
                                  currentPerm === 'edit'
                              ).length
                        }
                        onChange={(e) => {
                          if (e.target.checked) {
                            setSelectedFolderIds(
                              folders
                                .filter((f) => f.owner_id === user.id || currentPerm === 'edit')
                                .map((f) => f.id)
                            );
                            setSelectedFileIds(
                              files
                                .filter(
                                  (f) =>
                                    f.owner_id === user.id ||
                                    f.permission === 'edit' ||
                                    currentPerm === 'edit'
                                )
                                .map((f) => f.id)
                            );
                          } else {
                            setSelectedFolderIds([]);
                            setSelectedFileIds([]);
                          }
                        }}
                      />
                    )}
                  </th>
                  <th>Name</th>
                  <th>Owner / Access</th>
                  <th>Size / Version</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {sortedFolders.map((folder) => {
                  const canEditFolder = folder.owner_id === user.id || currentPerm === 'edit';
                  const isDropTarget = dragOverFolderId === folder.id;
                  return (
                    <tr
                      key={folder.id}
                      draggable={canEditFolder}
                      onDragStart={(e) => {
                        e.dataTransfer.setData(
                          'application/x-vaultdrive-item',
                          JSON.stringify({ type: 'folder', id: folder.id, name: folder.name })
                        );
                        e.dataTransfer.effectAllowed = 'move';
                      }}
                      onDragOver={(e) => {
                        if (e.dataTransfer.types.includes('application/x-vaultdrive-item')) {
                          e.preventDefault();
                          e.stopPropagation();
                          setDragOverFolderId(folder.id);
                        }
                      }}
                      onDragLeave={() => {
                        if (dragOverFolderId === folder.id) setDragOverFolderId(null);
                      }}
                      onDrop={(e) => handleDropIntoFolder(e, folder.id)}
                      style={
                        isDropTarget
                          ? { background: 'var(--bg-hover)', outline: '2px dashed var(--accent)' }
                          : undefined
                      }
                    >
                      <td>
                        {canEditFolder && (
                          <input
                            type="checkbox"
                            aria-label={`Select folder ${folder.name}`}
                            checked={selectedFolderIds.includes(folder.id)}
                            onChange={() => toggleFolderSelect(folder.id)}
                          />
                        )}
                      </td>
                      <td>
                        <button
                          className="row-link"
                          onClick={() => setCurrentFolderId(folder.id)}
                        >
                          <Folder size={17} color="#60a5fa" />
                          <span>{folder.name}</span>
                        </button>
                      </td>
                      <td>
                        <span style={{ color: 'var(--text-muted)', marginRight: 8 }}>
                          {folder.owner_name || user.name}
                        </span>
                        <span className="badge">
                          {folder.owner_id === user.id ? 'owner' : folder.permission || currentPerm}
                        </span>
                      </td>
                      <td style={{ color: 'var(--text-muted)' }}>Folder</td>
                      <td>
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                          {canEditFolder && (
                            <button
                              className="btn btn-sm"
                              onClick={() =>
                                setMoveTarget({
                                  fileIds: [],
                                  folderIds: [folder.id],
                                  label: `"${folder.name}"`,
                                })
                              }
                            >
                              <FolderInput size={13} /> Move
                            </button>
                          )}
                          {folder.owner_id === user.id && (
                            <button
                              className="btn btn-sm"
                              onClick={() =>
                                setShareTarget({
                                  type: 'folder',
                                  id: folder.id,
                                  name: folder.name,
                                })
                              }
                            >
                              <Share2 size={13} /> Share
                            </button>
                          )}
                          {canEditFolder && (
                            <button
                              className="btn btn-sm btn-danger"
                              onClick={() => handleDeleteFolder(folder.id, folder.name)}
                              title="Remove folder and its files from VaultDrive storage (does not touch your Mac/Files app)"
                            >
                              <Trash2 size={13} /> Remove from Storage
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}

                {sortedFiles.map((file) => {
                  const canEditFile =
                    file.owner_id === user.id ||
                    file.permission === 'edit' ||
                    currentPerm === 'edit';
                  return (
                    <tr
                      key={file.id}
                      draggable={canEditFile}
                      onDragStart={(e) => {
                        e.dataTransfer.setData(
                          'application/x-vaultdrive-item',
                          JSON.stringify({ type: 'file', id: file.id, name: file.name })
                        );
                        e.dataTransfer.effectAllowed = 'move';
                      }}
                    >
                      <td>
                        {canEditFile && (
                          <input
                            type="checkbox"
                            aria-label={`Select file ${file.name}`}
                            checked={selectedFileIds.includes(file.id)}
                            onChange={() => toggleFileSelect(file.id)}
                          />
                        )}
                      </td>
                      <td>
                        <button className="row-link" onClick={() => setActiveFileId(file.id)}>
                          <FileIcon size={17} color="#34d399" />
                          <span>{file.name}</span>
                        </button>
                      </td>
                      <td>
                        <span style={{ color: 'var(--text-muted)', marginRight: 8 }}>
                          {file.owner_name}
                        </span>
                        <span className="badge badge-green">
                          {file.owner_id === user.id ? 'owner' : file.permission || currentPerm}
                        </span>
                      </td>
                      <td style={{ color: 'var(--text-muted)' }}>
                        {formatBytes(file.size_bytes)} ·{' '}
                        <span className="badge badge-blue">v{file.version_number}</span>
                      </td>
                      <td>
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                          <button
                            className="btn btn-sm btn-primary"
                            onClick={() => setActiveFileId(file.id)}
                          >
                            View &amp; Annotate
                          </button>
                          <a
                            className="btn btn-sm"
                            href={inlineFileUrl(file.id)}
                            target="_blank"
                            rel="noopener noreferrer"
                            title="Open directly in browser tab without downloading"
                          >
                            <ExternalLink size={13} /> Tab
                          </a>
                          {canEditFile && (
                            <button
                              className="btn btn-sm"
                              onClick={() =>
                                setMoveTarget({
                                  fileIds: [file.id],
                                  folderIds: [],
                                  label: `"${file.name}"`,
                                })
                              }
                            >
                              <FolderInput size={13} /> Move
                            </button>
                          )}
                          {file.owner_id === user.id && (
                            <button
                              className="btn btn-sm"
                              onClick={() =>
                                setShareTarget({
                                  type: 'file',
                                  id: file.id,
                                  name: file.name,
                                })
                              }
                            >
                              <Share2 size={13} /> Share
                            </button>
                          )}
                          {canEditFile && (
                            <button
                              className="btn btn-sm btn-danger"
                              onClick={() => handleDeleteFile(file.id, file.name)}
                              title="Remove file from VaultDrive storage (does not touch your Mac/Files app)"
                            >
                              <Trash2 size={13} /> Remove from Storage
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </main>

      {uploadTasks.length > 0 && (
        <div className="upload-tray">
          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 8 }}>
            <strong style={{ fontSize: 13 }}>Chunked Uploads ({uploadTasks.length})</strong>
            <button
              className="btn btn-sm"
              onClick={() => setUploadTasks((prev) => prev.filter((t) => t.status === 'uploading'))}
            >
              Clear Done
            </button>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {uploadTasks.map((t) => {
              const pct =
                t.totalBytes > 0 ? Math.round((t.uploadedBytes / t.totalBytes) * 100) : 100;
              return (
                <div key={t.id} style={{ fontSize: 12 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6 }}>
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {t.relativePath ? `${t.relativePath}/` : ''}
                      {t.name}
                    </span>
                    <span className="badge">
                      {t.status === 'done'
                        ? 'Done'
                        : t.status === 'error'
                          ? 'Failed'
                          : `${pct}%`}
                    </span>
                  </div>
                  {t.error && (
                    <div style={{ color: 'var(--danger-text)', fontSize: 11, marginTop: 2 }}>{t.error}</div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {moveTarget && (
        <MoveToFolderModal
          fileIds={moveTarget.fileIds}
          folderIds={moveTarget.folderIds}
          currentFolderId={currentFolderId}
          itemLabel={moveTarget.label}
          onMoved={() => {
            setSelectedFileIds([]);
            setSelectedFolderIds([]);
            setNotice(`Moved ${moveTarget.label} successfully.`);
            refreshView();
          }}
          onClose={() => setMoveTarget(null)}
        />
      )}

      {showTransferModal && (
        <TransferFromFilesModal
          authStatus={authStatus}
          currentFolderId={currentFolderId}
          onComplete={refreshView}
          onClose={() => setShowTransferModal(false)}
        />
      )}

      {shareTarget && (
        <ShareModal
          resourceType={shareTarget.type}
          resourceId={shareTarget.id}
          resourceName={shareTarget.name}
          onClose={() => setShareTarget(null)}
        />
      )}

      {showInvites && <InviteModal onClose={() => setShowInvites(false)} />}

      {showSecurity && (
        <SecuritySettingsModal
          user={user}
          onUserUpdated={onUserUpdated}
          onClose={() => setShowSecurity(false)}
        />
      )}

      {showHealth && <AdminHealthModal onClose={() => setShowHealth(false)} />}

      {activeFileId && (
        <FileStudioModal
          fileId={activeFileId}
          currentUser={user}
          resolvedTheme={resolvedTheme}
          onClose={() => setActiveFileId(null)}
          onFileChanged={refreshView}
        />
      )}
    </div>
  );
}
