import React, { useEffect, useState } from 'react';
import { Copy, Check, KeyRound, X } from 'lucide-react';
import { api } from '../api';

interface Props {
  onClose: () => void;
}

export function InviteModal({ onClose }: Props) {
  const [email, setEmail] = useState('');
  const [ttlHours, setTtlHours] = useState(72);
  const [generatedCode, setGeneratedCode] = useState('');
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');
  const [invites, setInvites] = useState<
    Array<{
      id: string;
      email: string | null;
      expires_at: number;
      used_at: number | null;
      created_at: number;
      used_by_email: string | null;
    }>
  >([]);

  const loadInvites = async () => {
    try {
      const res = await api.listInvites();
      setInvites(res.invites);
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    loadInvites();
  }, []);

  const handleGenerate = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    try {
      const res = await api.createInvite({ email: email.trim() || undefined, ttlHours });
      setGeneratedCode(res.inviteCode);
      setEmail('');
      await loadInvites();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create invite');
    }
  };

  const handleCopy = async () => {
    await navigator.clipboard.writeText(generatedCode);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}>
          <h2 style={{ margin: 0, fontSize: 17, display: 'flex', alignItems: 'center', gap: 8 }}>
            <KeyRound size={18} /> Invite Collaborator
          </h2>
          <button className="btn btn-sm" onClick={onClose}>
            <X size={14} />
          </button>
        </div>

        <p style={{ marginTop: 0, fontSize: 13, color: 'var(--text-muted)' }}>
          Generate a single-use invite code so another person can create their own login account and
          view/annotate files you share with them.
        </p>

        {error && <div className="error-banner">{error}</div>}

        <form onSubmit={handleGenerate}>
          <div className="form-group">
            <label>Restrict to Email (optional — leave blank for any email)</label>
            <input
              className="input"
              type="email"
              placeholder="collaborator@example.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </div>
          <div className="form-group">
            <label>Expires After (hours)</label>
            <input
              className="input"
              type="number"
              min={1}
              max={720}
              value={ttlHours}
              onChange={(e) => setTtlHours(Number(e.target.value))}
            />
          </div>
          <button className="btn btn-primary" type="submit">
            Generate Invite Code
          </button>
        </form>

        {generatedCode && (
          <div className="success-banner" style={{ marginTop: 14 }}>
            <div style={{ fontWeight: 600, marginBottom: 6 }}>Single-Use Invite Code Created:</div>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <code
                style={{
                  flex: 1,
                  padding: '6px 8px',
                  background: 'rgba(0,0,0,0.35)',
                  borderRadius: 6,
                  wordBreak: 'break-all',
                }}
              >
                {generatedCode}
              </code>
              <button type="button" className="btn btn-sm" onClick={handleCopy}>
                {copied ? <Check size={14} /> : <Copy size={14} />}
                {copied ? 'Copied' : 'Copy'}
              </button>
            </div>
          </div>
        )}

        {invites.length > 0 && (
          <div style={{ marginTop: 18 }}>
            <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 8 }}>
              Recent Invites
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {invites.slice(0, 6).map((inv) => (
                <div
                  key={inv.id}
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    fontSize: 12,
                    padding: '6px 8px',
                    background: 'var(--bg-card)',
                    borderRadius: 6,
                  }}
                >
                  <span>{inv.email || 'Any email'}</span>
                  <span className="badge">
                    {inv.used_by_email
                      ? `Used by ${inv.used_by_email}`
                      : inv.expires_at <= Date.now()
                        ? 'Expired'
                        : 'Active'}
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
