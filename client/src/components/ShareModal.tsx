import React, { useEffect, useState } from 'react';
import { Share2, Trash2, X } from 'lucide-react';
import { api } from '../api';
import type { AuthUser, ShareEntry } from '../types';

interface Props {
  resourceType: 'folder' | 'file';
  resourceId: string;
  resourceName: string;
  onClose: () => void;
}

export function ShareModal({ resourceType, resourceId, resourceName, onClose }: Props) {
  const [shares, setShares] = useState<ShareEntry[]>([]);
  const [users, setUsers] = useState<Array<AuthUser & { created_at: number }>>([]);
  const [targetEmail, setTargetEmail] = useState('');
  const [permission, setPermission] = useState<'view' | 'annotate' | 'edit'>('annotate');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  const loadData = async () => {
    setLoading(true);
    try {
      const [shareRes, userRes] = await Promise.all([
        api.getShares(resourceType, resourceId),
        api.listUsers(),
      ]);
      setShares(shareRes.shares);
      setUsers(userRes.users);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load sharing details');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, [resourceType, resourceId]);

  const handleGrant = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    try {
      await api.upsertShare({
        resourceType,
        resourceId,
        targetEmail,
        permission,
      });
      setTargetEmail('');
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to share');
    }
  };

  const handleRevoke = async (shareId: string) => {
    setError('');
    try {
      await api.revokeShare(shareId);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to revoke share');
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
          <h2 style={{ margin: 0, fontSize: 17, display: 'flex', alignItems: 'center', gap: 8 }}>
            <Share2 size={18} /> Share {resourceType === 'folder' ? 'Folder' : 'File'}
          </h2>
          <button className="btn btn-sm" onClick={onClose}>
            <X size={14} />
          </button>
        </div>

        <div style={{ fontSize: 13, color: 'var(--text-muted)', marginBottom: 14 }}>
          Grant another user account access to <strong>{resourceName}</strong>
          {resourceType === 'folder' ? ' (applies to all nested subfolders and files inside).' : '.'}
        </div>

        {error && <div className="error-banner">{error}</div>}

        <form onSubmit={handleGrant} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div className="form-group" style={{ marginBottom: 0 }}>
            <label>Collaborator Email</label>
            <input
              className="input"
              type="email"
              list="vaultdrive-user-list"
              required
              placeholder="collaborator@example.com"
              value={targetEmail}
              onChange={(e) => setTargetEmail(e.target.value)}
            />
            <datalist id="vaultdrive-user-list">
              {users.map((u) => (
                <option key={u.id} value={u.email}>
                  {u.name}
                </option>
              ))}
            </datalist>
          </div>

          <div className="form-group" style={{ marginBottom: 0 }}>
            <label>Access Level</label>
            <select
              className="input"
              value={permission}
              onChange={(e) => setPermission(e.target.value as 'view' | 'annotate' | 'edit')}
            >
              <option value="view">View only (open inline in site/browser without downloading)</option>
              <option value="annotate">
                Annotate &amp; Upload Annotated Versions (recommended for reviewers)
              </option>
              <option value="edit">Full Editor (edit source files, upload subfolders, delete)</option>
            </select>
          </div>

          <button className="btn btn-primary" type="submit">
            Grant / Update Access
          </button>
        </form>

        <div style={{ marginTop: 18 }}>
          <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 8 }}>
            People With Access
          </div>
          {loading ? (
            <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>Loading...</div>
          ) : shares.length === 0 ? (
            <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>
              Private — only you can access this {resourceType}.
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {shares.map((s) => (
                <div
                  key={s.id}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    padding: '8px 10px',
                    background: 'var(--bg-card)',
                    border: '1px solid var(--border)',
                    borderRadius: 8,
                  }}
                >
                  <div>
                    <div style={{ fontSize: 13, fontWeight: 600 }}>{s.name}</div>
                    <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>{s.email}</div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span className="badge badge-blue">{s.permission}</span>
                    <button
                      className="btn btn-sm btn-danger"
                      type="button"
                      title="Revoke access"
                      onClick={() => handleRevoke(s.id)}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
