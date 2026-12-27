import React, { useEffect, useMemo, useState } from 'react';
import { Folder, FolderInput, FolderPlus, Home, X } from 'lucide-react';
import { api } from '../api';
import type { FolderTreeItem } from '../types';

interface Props {
  fileIds: string[];
  folderIds: string[];
  currentFolderId: string | null;
  itemLabel: string;
  onMoved: () => void;
  onClose: () => void;
}

export function MoveToFolderModal({
  fileIds,
  folderIds,
  currentFolderId,
  itemLabel,
  onMoved,
  onClose,
}: Props) {
  const [folders, setFolders] = useState<FolderTreeItem[]>([]);
  const [selectedTargetId, setSelectedTargetId] = useState<string | null>(currentFolderId);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [error, setError] = useState('');

  const loadTree = async () => {
    setLoading(true);
    setError('');
    try {
      const res = await api.getFolderTree();
      setFolders(res.folders);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load folders');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadTree();
  }, []);

  const blockedIds = useMemo(() => {
    const blocked = new Set<string>(folderIds);
    const byId = new Map(folders.map((f) => [f.id, f]));
    for (const f of folders) {
      let cur = f.parent_id ? byId.get(f.parent_id) : undefined;
      const seen = new Set<string>();
      while (cur && !seen.has(cur.id)) {
        seen.add(cur.id);
        if (blocked.has(cur.id)) {
          blocked.add(f.id);
          break;
        }
        cur = cur.parent_id ? byId.get(cur.parent_id) : undefined;
      }
    }
    return blocked;
  }, [folders, folderIds]);

  const handleCreateTarget = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newFolderName.trim();
    if (!trimmed) return;
    setCreatingFolder(true);
    setError('');
    try {
      const parentForNew =
        selectedTargetId && !blockedIds.has(selectedTargetId) ? selectedTargetId : null;
      const res = await api.createFolder(trimmed, parentForNew);
      setNewFolderName('');
      await loadTree();
      setSelectedTargetId(res.folder.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to create folder');
    } finally {
      setCreatingFolder(false);
    }
  };

  const handleMove = async () => {
    setSubmitting(true);
    setError('');
    try {
      await api.moveItems({
        fileIds,
        folderIds,
        targetFolderId: selectedTargetId,
      });
      onMoved();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to move selected items');
    } finally {
      setSubmitting(false);
    }
  };

  const targetIsBlocked = selectedTargetId !== null && blockedIds.has(selectedTargetId);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" style={{ maxWidth: 500 }} onClick={(e) => e.stopPropagation()}>
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            marginBottom: 12,
          }}
        >
          <h2 style={{ margin: 0, fontSize: 17, display: 'flex', alignItems: 'center', gap: 8 }}>
            <FolderInput size={18} color="#3b82f6" /> Move {itemLabel}
          </h2>
          <button className="btn btn-sm" onClick={onClose} aria-label="Close">
            <X size={14} />
          </button>
        </div>

        <p style={{ margin: '0 0 12px', fontSize: 13, color: 'var(--text-muted)' }}>
          Pick the destination folder in your vault:
        </p>

        {error && <div className="error-banner">{error}</div>}

        <div
          style={{
            border: '1px solid var(--border)',
            borderRadius: 10,
            maxHeight: 260,
            overflowY: 'auto',
            marginBottom: 12,
            background: 'var(--bg-card)',
          }}
        >
          <button
            type="button"
            onClick={() => setSelectedTargetId(null)}
            style={{
              width: '100%',
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              padding: '10px 12px',
              border: 'none',
              borderBottom: '1px solid var(--border)',
              background: selectedTargetId === null ? 'var(--bg-hover)' : 'transparent',
              textAlign: 'left',
              fontWeight: selectedTargetId === null ? 600 : 400,
            }}
          >
            <Home size={15} color="#3b82f6" />
            <span>My Vault (Root)</span>
          </button>

          {loading ? (
            <div style={{ padding: 14, fontSize: 13, color: 'var(--text-muted)' }}>
              Loading folders...
            </div>
          ) : folders.length === 0 ? (
            <div style={{ padding: 14, fontSize: 12, color: 'var(--text-muted)' }}>
              No subfolders yet — create one below.
            </div>
          ) : (
            folders.map((folder) => {
              const disabled = blockedIds.has(folder.id);
              const selected = selectedTargetId === folder.id;
              return (
                <button
                  key={folder.id}
                  type="button"
                  disabled={disabled}
                  onClick={() => setSelectedTargetId(folder.id)}
                  style={{
                    width: '100%',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    padding: '9px 12px',
                    border: 'none',
                    borderBottom: '1px solid var(--border)',
                    background: selected ? 'var(--bg-hover)' : 'transparent',
                    textAlign: 'left',
                    opacity: disabled ? 0.45 : 1,
                    cursor: disabled ? 'not-allowed' : 'pointer',
                    fontWeight: selected ? 600 : 400,
                  }}
                >
                  <Folder size={15} color="#60a5fa" />
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {folder.path}
                  </span>
                </button>
              );
            })
          )}
        </div>

        <form onSubmit={handleCreateTarget} style={{ display: 'flex', gap: 8, marginBottom: 14 }}>
          <input
            className="input"
            placeholder="Create new subfolder here..."
            value={newFolderName}
            onChange={(e) => setNewFolderName(e.target.value)}
          />
          <button
            className="btn btn-sm"
            type="submit"
            disabled={creatingFolder || !newFolderName.trim()}
          >
            <FolderPlus size={14} /> New
          </button>
        </form>

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button className="btn" type="button" onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn btn-primary"
            type="button"
            disabled={submitting || targetIsBlocked}
            onClick={handleMove}
          >
            {submitting ? 'Moving...' : 'Move Here'}
          </button>
        </div>
      </div>
    </div>
  );
}
