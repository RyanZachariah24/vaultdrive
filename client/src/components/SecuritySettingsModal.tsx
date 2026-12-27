import React, { useEffect, useState } from 'react';
import { Check, Copy, LogOut, Shield, ShieldAlert, Smartphone, X } from 'lucide-react';
import { api } from '../api';
import type { AuthUser } from '../types';

interface Props {
  user: AuthUser;
  onUserUpdated: () => void;
  onClose: () => void;
}

export function SecuritySettingsModal({ user, onUserUpdated, onClose }: Props) {
  const [setupSecret, setSetupSecret] = useState('');
  const [otpUri, setOtpUri] = useState('');
  const [verifyCode, setVerifyCode] = useState('');
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [disablePassword, setDisablePassword] = useState('');
  const [sessions, setSessions] = useState<
    Array<{
      id: string;
      userAgent: string;
      expiresAt: number;
      createdAt: number;
      isCurrent: boolean;
    }>
  >([]);
  const [copiedUri, setCopiedUri] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');

  const loadSessions = async () => {
    try {
      const res = await api.listSessions();
      setSessions(res.sessions);
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    loadSessions();
  }, []);

  const start2faSetup = async () => {
    setError('');
    setSuccess('');
    try {
      const res = await api.setup2fa();
      setSetupSecret(res.secret);
      setOtpUri(res.otpauthUri);
      setVerifyCode('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to start 2FA setup');
    }
  };

  const confirmEnable2fa = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    try {
      const res = await api.enable2fa({ secret: setupSecret, code: verifyCode });
      setRecoveryCodes(res.recoveryCodes);
      setSetupSecret('');
      setOtpUri('');
      setSuccess('2FA authenticator enabled! Save your single-use recovery codes below.');
      onUserUpdated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to enable 2FA');
    }
  };

  const handleDisable2fa = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    try {
      await api.disable2fa(disablePassword);
      setDisablePassword('');
      setRecoveryCodes([]);
      setSuccess('Two-factor authentication has been disabled.');
      onUserUpdated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to disable 2FA');
    }
  };

  const handleRevokeOthers = async () => {
    setError('');
    try {
      await api.revokeOtherSessions();
      setSuccess('Signed out all other active sessions.');
      await loadSessions();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to revoke sessions');
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" style={{ maxWidth: 580 }} onClick={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}>
          <h2 style={{ margin: 0, fontSize: 17, display: 'flex', alignItems: 'center', gap: 8 }}>
            <Shield size={18} color="#10b981" /> Account Security &amp; 2FA
          </h2>
          <button className="btn btn-sm" onClick={onClose}>
            <X size={14} />
          </button>
        </div>

        {error && <div className="error-banner">{error}</div>}
        {success && <div className="success-banner">{success}</div>}

        <div
          style={{
            padding: 14,
            borderRadius: 10,
            background: 'var(--bg-card)',
            border: '1px solid var(--border)',
            marginBottom: 16,
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
            <strong style={{ fontSize: 14, display: 'flex', alignItems: 'center', gap: 6 }}>
              <Smartphone size={15} /> Authenticator 2FA (TOTP)
            </strong>
            <span className={`badge ${user.totpEnabled ? 'badge-green' : 'badge-amber'}`}>
              {user.totpEnabled ? 'Enabled' : 'Not enabled'}
            </span>
          </div>

          {!user.totpEnabled && !setupSecret && (
            <>
              <p style={{ margin: '6px 0 12px', fontSize: 13, color: 'var(--text-muted)' }}>
                Protect your account with Google Authenticator, Apple Passwords, 1Password, or any
                TOTP app.
              </p>
              <button className="btn btn-primary btn-sm" onClick={start2faSetup}>
                Set Up Authenticator 2FA
              </button>
            </>
          )}

          {setupSecret && (
            <form onSubmit={confirmEnable2fa} style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 10 }}>
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                Add this secret key manually in your authenticator app (or copy the `otpauth://`
                URI):
              </div>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <code
                  style={{
                    flex: 1,
                    padding: '8px 10px',
                    background: 'var(--bg)',
                    borderRadius: 6,
                    fontSize: 13,
                    letterSpacing: 1,
                  }}
                >
                  {setupSecret}
                </code>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={async () => {
                    await navigator.clipboard.writeText(otpUri || setupSecret);
                    setCopiedUri(true);
                    setTimeout(() => setCopiedUri(false), 1500);
                  }}
                >
                  {copiedUri ? <Check size={13} /> : <Copy size={13} />}
                  {copiedUri ? 'Copied URI' : 'Copy URI'}
                </button>
              </div>
              <input
                className="input"
                type="text"
                required
                placeholder="Enter 6-digit code from your app"
                value={verifyCode}
                onChange={(e) => setVerifyCode(e.target.value)}
              />
              <div style={{ display: 'flex', gap: 8 }}>
                <button className="btn btn-success btn-sm" type="submit">
                  Confirm &amp; Activate 2FA
                </button>
                <button
                  className="btn btn-sm"
                  type="button"
                  onClick={() => {
                    setSetupSecret('');
                    setOtpUri('');
                  }}
                >
                  Cancel
                </button>
              </div>
            </form>
          )}

          {recoveryCodes.length > 0 && (
            <div style={{ marginTop: 12, padding: 10, background: 'var(--bg)', borderRadius: 8 }}>
              <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--warning-text)', marginBottom: 6 }}>
                Save these single-use recovery codes somewhere safe (shown once):
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6, fontFamily: 'monospace', fontSize: 12 }}>
                {recoveryCodes.map((rc) => (
                  <div key={rc}>{rc}</div>
                ))}
              </div>
            </div>
          )}

          {user.totpEnabled && (
            <form onSubmit={handleDisable2fa} style={{ display: 'flex', gap: 8, marginTop: 10 }}>
              <input
                className="input"
                type="password"
                required
                placeholder="Confirm password to disable 2FA"
                value={disablePassword}
                onChange={(e) => setDisablePassword(e.target.value)}
              />
              <button className="btn btn-danger btn-sm" type="submit">
                <ShieldAlert size={13} /> Disable
              </button>
            </form>
          )}
        </div>

        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
            <strong style={{ fontSize: 13 }}>Active Sessions ({sessions.length})</strong>
            {sessions.length > 1 && (
              <button className="btn btn-sm btn-danger" onClick={handleRevokeOthers}>
                <LogOut size={13} /> Sign Out Other Devices
              </button>
            )}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {sessions.map((s) => (
              <div
                key={s.id}
                style={{
                  padding: '8px 10px',
                  background: 'var(--bg-card)',
                  border: '1px solid var(--border)',
                  borderRadius: 8,
                  fontSize: 12,
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {s.userAgent}
                  </span>
                  {s.isCurrent && <span className="badge badge-green">Current</span>}
                </div>
                <div style={{ color: 'var(--text-muted)', fontSize: 11, marginTop: 2 }}>
                  Signed in {new Date(s.createdAt).toLocaleString()}
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
