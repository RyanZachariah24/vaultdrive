import { useEffect, useState } from 'react';
import {
  Activity,
  CheckCircle2,
  Database,
  Download,
  HardDrive,
  RefreshCw,
  ShieldCheck,
  X,
} from 'lucide-react';
import { api, formatBytes } from '../api';
import type { AdminHealth, IntegrityReport } from '../types';

interface Props {
  onClose: () => void;
}

export function AdminHealthModal({ onClose }: Props) {
  const [health, setHealth] = useState<AdminHealth | null>(null);
  const [report, setReport] = useState<IntegrityReport | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [error, setError] = useState('');

  const loadHealth = async () => {
    setError('');
    try {
      const res = await api.getAdminHealth();
      setHealth(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load vault health');
    }
  };

  useEffect(() => {
    loadHealth();
  }, []);

  const runIntegrityCheck = async () => {
    setVerifying(true);
    setError('');
    try {
      const res = await api.verifyIntegrity();
      setReport(res);
      await loadHealth();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Integrity verification failed');
    } finally {
      setVerifying(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" style={{ maxWidth: 680 }} onClick={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}>
          <h2 style={{ margin: 0, fontSize: 17, display: 'flex', alignItems: 'center', gap: 8 }}>
            <Activity size={18} color="#3b82f6" /> Vault Storage Health, Integrity &amp; Backups
          </h2>
          <button className="btn btn-sm" onClick={onClose}>
            <X size={14} />
          </button>
        </div>

        {error && <div className="error-banner">{error}</div>}

        {!health ? (
          <div style={{ color: 'var(--text-muted)', fontSize: 13 }}>Loading telemetry...</div>
        ) : (
          <>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginBottom: 14 }}>
              <div className="comment-card">
                <div style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 4 }}>
                  PRIMARY STORAGE ENGINE
                </div>
                <strong style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <HardDrive size={14} color="#10b981" />
                  {health.storageDriver === 's3'
                    ? `S3 / R2 (${health.s3Bucket || 'configured'})`
                    : 'Local Encrypted Disk CAS'}
                </strong>
                {health.diskFreeBytes !== null && health.diskTotalBytes !== null && (
                  <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>
                    Host disk free: <strong>{formatBytes(health.diskFreeBytes)}</strong> /{' '}
                    {formatBytes(health.diskTotalBytes)}
                  </div>
                )}
              </div>

              <div className="comment-card">
                <div style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 4 }}>
                  CRYPTOGRAPHY &amp; REDUNDANCY
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  <span className={`badge ${health.encryptionEnabled ? 'badge-green' : 'badge-amber'}`}>
                    {health.encryptionEnabled ? 'AES-256-GCM Active' : 'Unencrypted'}
                  </span>
                  <span className={`badge ${health.compressionEnabled ? 'badge-blue' : ''}`}>
                    {health.compressionEnabled ? 'Zstd Active' : 'Zstd Off'}
                  </span>
                  <span className={`badge ${health.hasMirror ? 'badge-green' : ''}`}>
                    {health.hasMirror ? `Mirrored (${health.mirrorTarget})` : 'No Secondary Mirror'}
                  </span>
                  <span className={`badge ${health.clamavEnabled ? 'badge-green' : ''}`}>
                    {health.clamavEnabled ? 'ClamAV Active' : 'Magic-Byte Inspection'}
                  </span>
                </div>
                <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 6 }}>
                  Master Key Fingerprint: <code>{health.masterKeyFingerprint}</code>
                </div>
              </div>
            </div>

            <div className="comment-card" style={{ marginBottom: 14 }}>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, justifyContent: 'space-between', alignItems: 'center' }}>
                <div>
                  <strong style={{ fontSize: 13 }}>Stored Blobs &amp; Cryptographic Integrity</strong>
                  <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2 }}>
                    {health.blobTotals.unique_blobs} unique blobs · Raw{' '}
                    {formatBytes(health.blobTotals.raw_bytes)} → Stored{' '}
                    {formatBytes(health.blobTotals.stored_bytes)} ·{' '}
                    {health.blobTotals.encrypted_blobs} encrypted ·{' '}
                    {health.blobTotals.compressed_blobs} zstd-compressed
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    className="btn btn-sm btn-primary"
                    disabled={verifying}
                    onClick={runIntegrityCheck}
                  >
                    <RefreshCw size={13} />
                    {verifying ? 'Scrubbing...' : 'Verify All Blobs'}
                  </button>
                  <a className="btn btn-sm btn-success" href="/api/admin/backup-db">
                    <Database size={13} /> <Download size={13} /> Backup DB
                  </a>
                </div>
              </div>

              {report && (
                <div
                  className={report.corrupted === 0 && report.missing === 0 ? 'success-banner' : 'error-banner'}
                  style={{ marginTop: 12, marginBottom: 0 }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
                    <CheckCircle2 size={15} />
                    Verified {report.checked} blob(s): {report.healthy} healthy,{' '}
                    {report.repairedFromMirror} repaired from mirror, {report.corrupted} corrupted,{' '}
                    {report.missing} missing.
                  </div>
                  {report.issues.length > 0 && (
                    <div style={{ fontSize: 12, marginTop: 6 }}>
                      {report.issues.map((issue) => (
                        <div key={issue.sha256}>
                          <code>{issue.sha256.slice(0, 12)}</code>: {issue.status} ({issue.detail})
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>

            <div>
              <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 8, display: 'flex', alignItems: 'center', gap: 6 }}>
                <ShieldCheck size={14} /> Recent Vault Activity &amp; Security Audit Log
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 200, overflowY: 'auto' }}>
                {health.securityEvents.map((ev) => (
                  <div
                    key={ev.id}
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      gap: 10,
                      padding: '6px 10px',
                      background: 'var(--bg-card)',
                      borderRadius: 6,
                      fontSize: 12,
                    }}
                  >
                    <span>
                      <strong>{ev.action}</strong>{' '}
                      <span style={{ color: 'var(--text-muted)' }}>
                        ({ev.actor_email || 'system'})
                      </span>
                    </span>
                    <span style={{ color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
                      {new Date(ev.created_at).toLocaleTimeString()}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
