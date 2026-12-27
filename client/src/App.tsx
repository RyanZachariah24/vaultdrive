import { useEffect, useState } from 'react';
import { api } from './api';
import { useTheme } from './theme';
import type { AuthStatus, AuthUser } from './types';
import { AuthScreen } from './components/AuthScreen';
import { FolderExplorer } from './components/FolderExplorer';

export default function App() {
  const { preference, resolvedTheme, setPreference } = useTheme();
  const [status, setStatus] = useState<AuthStatus | null>(null);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [error, setError] = useState('');

  const loadStatus = async () => {
    try {
      const res = await api.getAuthStatus();
      setStatus(res);
      setUser(res.user);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to connect to VaultDrive server');
    }
  };

  useEffect(() => {
    loadStatus();
  }, []);

  if (error) {
    return (
      <div className="auth-page">
        <div className="auth-card">
          <div className="error-banner">{error}</div>
          <button className="btn btn-primary" onClick={loadStatus}>
            Retry Connection
          </button>
        </div>
      </div>
    );
  }

  if (!status) {
    return (
      <div className="auth-page">
        <div style={{ color: 'var(--text-muted)' }}>Connecting securely to VaultDrive...</div>
      </div>
    );
  }

  if (!user) {
    return (
      <AuthScreen
        status={status}
        themePreference={preference}
        onThemeChange={setPreference}
        onAuthenticated={async (authedUser) => {
          setUser(authedUser);
          const refreshed = await api.getAuthStatus();
          setStatus(refreshed);
        }}
      />
    );
  }

  return (
    <FolderExplorer
      user={user}
      authStatus={status}
      themePreference={preference}
      resolvedTheme={resolvedTheme}
      onThemeChange={setPreference}
      onUserUpdated={loadStatus}
      onLogout={async () => {
        await api.logout();
        setUser(null);
        await loadStatus();
      }}
    />
  );
}
