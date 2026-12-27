import React, { useState } from 'react';
import { KeyRound, Lock, LogIn, ShieldCheck, UserPlus } from 'lucide-react';
import { api } from '../api';
import type { ThemePreference } from '../theme';
import type { AuthStatus, AuthUser } from '../types';
import { ThemeSwitcher } from './ThemeSwitcher';

interface Props {
  status: AuthStatus;
  themePreference: ThemePreference;
  onThemeChange: (next: ThemePreference) => void;
  onAuthenticated: (user: AuthUser) => void;
}

export function AuthScreen({ status, themePreference, onThemeChange, onAuthenticated }: Props) {
  const [mode, setMode] = useState<'login' | 'register'>(
    status.needsBootstrapAdmin ? 'register' : 'login'
  );
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [inviteCode, setInviteCode] = useState('');
  const [mfaToken, setMfaToken] = useState('');
  const [mfaCode, setMfaCode] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setSubmitting(true);

    try {
      if (mfaToken) {
        const res = await api.loginMfa({ mfaToken, code: mfaCode });
        onAuthenticated(res.user);
      } else if (mode === 'register') {
        const res = await api.register({ email, name, password, inviteCode });
        onAuthenticated(res.user);
      } else {
        const res = await api.login({ email, password });
        if (res.mfaRequired && res.mfaToken) {
          setMfaToken(res.mfaToken);
          setMfaCode('');
        } else if (res.user) {
          onAuthenticated(res.user);
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Authentication failed');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="auth-page">
      <div className="auth-theme-corner">
        <ThemeSwitcher preference={themePreference} onChange={onThemeChange} />
      </div>
      <div className="auth-card">
        <div className="auth-header">
          <div className="auth-logo">
            <ShieldCheck size={22} />
          </div>
          <div>
            <h1 style={{ margin: 0, fontSize: 20 }}>VaultDrive</h1>
            <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              Encrypted Maximum-Storage &amp; Browser Annotation Vault
            </div>
          </div>
        </div>

        {status.needsBootstrapAdmin && (
          <div className="success-banner">
            First-time setup: create your <strong>Vault Admin</strong> account to initialize the
            vault.
          </div>
        )}

        {!status.needsBootstrapAdmin && !mfaToken && (
          <div style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
            <button
              type="button"
              className={`btn ${mode === 'login' ? 'btn-primary' : ''}`}
              style={{ flex: 1, justifyContent: 'center' }}
              onClick={() => {
                setMode('login');
                setError('');
              }}
            >
              <LogIn size={15} /> Sign In
            </button>
            <button
              type="button"
              className={`btn ${mode === 'register' ? 'btn-primary' : ''}`}
              style={{ flex: 1, justifyContent: 'center' }}
              onClick={() => {
                setMode('register');
                setError('');
              }}
            >
              <UserPlus size={15} />
              {status.registrationMode === 'invite' ? 'Use Invite Code' : 'Create Account'}
            </button>
          </div>
        )}

        {error && <div className="error-banner">{error}</div>}

        {mfaToken ? (
          <form onSubmit={handleSubmit}>
            <div className="success-banner" style={{ marginBottom: 14 }}>
              Two-factor authentication is enabled on this account. Enter your 6-digit authenticator
              code or a single-use recovery code.
            </div>
            <div className="form-group">
              <label>Authenticator or Recovery Code</label>
              <input
                className="input"
                type="text"
                required
                autoFocus
                placeholder="123456 or ABCD-EF12"
                value={mfaCode}
                onChange={(e) => setMfaCode(e.target.value)}
              />
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <button
                className="btn btn-primary"
                type="submit"
                disabled={submitting}
                style={{ flex: 1, justifyContent: 'center' }}
              >
                <KeyRound size={15} /> {submitting ? 'Verifying...' : 'Verify 2FA Code'}
              </button>
              <button
                className="btn"
                type="button"
                onClick={() => {
                  setMfaToken('');
                  setMfaCode('');
                  setError('');
                }}
              >
                Back
              </button>
            </div>
          </form>
        ) : (
          <form onSubmit={handleSubmit}>
            {mode === 'register' && (
              <div className="form-group">
                <label>Full Name</label>
                <input
                  className="input"
                  type="text"
                  required
                  minLength={2}
                  placeholder="Alex Rivera"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </div>
            )}

            <div className="form-group">
              <label>Email Address</label>
              <input
                className="input"
                type="email"
                required
                placeholder="you@example.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </div>

            <div className="form-group">
              <label>Password (min 8 chars)</label>
              <input
                className="input"
                type="password"
                required
                minLength={8}
                placeholder="••••••••••••"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </div>

            {mode === 'register' &&
              !status.needsBootstrapAdmin &&
              status.registrationMode === 'invite' && (
                <div className="form-group">
                  <label>Admin Invite Code</label>
                  <input
                    className="input"
                    type="text"
                    required
                    placeholder="Paste invite code from vault admin"
                    value={inviteCode}
                    onChange={(e) => setInviteCode(e.target.value)}
                  />
                </div>
              )}

            <button
              className="btn btn-primary"
              type="submit"
              disabled={submitting}
              style={{ width: '100%', justifyContent: 'center', padding: '10px 14px', marginTop: 6 }}
            >
              <Lock size={15} />
              {submitting
                ? 'Verifying...'
                : status.needsBootstrapAdmin
                  ? 'Create Admin Account'
                  : mode === 'register'
                    ? 'Create Account'
                    : 'Sign In Safely'}
            </button>
          </form>
        )}

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 14 }}>
          {status.encryptionEnabled && <span className="badge badge-green">AES-256-GCM</span>}
          {status.compressionEnabled && <span className="badge badge-blue">Zstd</span>}
          <span className="badge">{status.storageDriver.toUpperCase()}</span>
          {status.hasMirror && <span className="badge badge-amber">Mirrored</span>}
        </div>
      </div>
    </div>
  );
}
