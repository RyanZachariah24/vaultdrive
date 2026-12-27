import React, { useEffect, useRef, useState } from 'react';
import {
  Download,
  ExternalLink,
  History,
  MessageSquare,
  RotateCcw,
  Shield,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { api, formatBytes, inlineFileUrl, uploadBlobInChunks } from '../api';
import type { ResolvedTheme } from '../theme';
import type {
  AnnotationRecord,
  AuditEntry,
  AuthUser,
  FileVersion,
  PermissionLevel,
} from '../types';
import { PdfAnnotator } from './viewers/PdfAnnotator';
import { ImageAnnotator } from './viewers/ImageAnnotator';
import { TextCodeEditor } from './viewers/TextCodeEditor';
import { OfficeViewer } from './viewers/OfficeViewer';
import { MediaViewer } from './viewers/MediaViewer';

interface Props {
  fileId: string;
  currentUser: AuthUser;
  resolvedTheme: ResolvedTheme;
  onClose: () => void;
  onFileChanged: () => void;
}

const TEXT_EXTENSIONS = new Set([
  '.txt',
  '.log',
  '.md',
  '.markdown',
  '.json',
  '.csv',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.py',
  '.css',
  '.html',
  '.htm',
  '.xml',
  '.yaml',
  '.yml',
]);

function getExtension(name: string): string {
  const idx = name.lastIndexOf('.');
  return idx >= 0 ? name.slice(idx).toLowerCase() : '';
}

function sourceLabel(kind: FileVersion['source_kind']): string {
  if (kind === 'in_site_edit') return 'In-Site Edit';
  if (kind === 'browser_upload') return 'Browser Annotated';
  if (kind === 'restore') return 'Restored';
  return 'Upload';
}

export function FileStudioModal({ fileId, currentUser, resolvedTheme, onClose, onFileChanged }: Props) {
  const browserReuploadRef = useRef<HTMLInputElement | null>(null);

  const [fileName, setFileName] = useState('');
  const [ownerName, setOwnerName] = useState('');
  const [permission, setPermission] = useState<PermissionLevel>('view');
  const [versions, setVersions] = useState<FileVersion[]>([]);
  const [activeVersionId, setActiveVersionId] = useState('');
  const [annotations, setAnnotations] = useState<AnnotationRecord[]>([]);
  const [audit, setAudit] = useState<AuditEntry[]>([]);
  const [tab, setTab] = useState<'comments' | 'versions' | 'audit'>('comments');
  const [commentBody, setCommentBody] = useState('');
  const [commentAnchor, setCommentAnchor] = useState('');
  const [uploadingBrowserCopy, setUploadingBrowserCopy] = useState(false);
  const [error, setError] = useState('');
  const [banner, setBanner] = useState('');
  const [loading, setLoading] = useState(true);

  const canAnnotate =
    permission === 'annotate' || permission === 'edit' || permission === 'owner';
  const canEdit = permission === 'edit' || permission === 'owner';

  const loadDetails = async (preferVersionId?: string) => {
    try {
      const [detailRes, annRes] = await Promise.all([
        api.getFileDetails(fileId),
        api.getAnnotations(fileId),
      ]);
      setFileName(detailRes.file.name);
      setOwnerName(detailRes.file.owner_name);
      setPermission(detailRes.permission);
      setVersions(detailRes.versions);
      setAudit(detailRes.audit);
      setAnnotations(annRes.annotations);
      setActiveVersionId(preferVersionId || detailRes.file.current_version_id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load file');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    setLoading(true);
    loadDetails();
  }, [fileId]);

  const activeVersion =
    versions.find((v) => v.id === activeVersionId) || versions[0] || null;

  const handleVersionSaved = async (newVersionId: string) => {
    setBanner('New version saved safely. Previous versions remain intact.');
    await loadDetails(newVersionId);
    onFileChanged();
  };

  const handleBrowserAnnotatedUpload = async (file: File) => {
    if (!canAnnotate) return;
    setUploadingBrowserCopy(true);
    setError('');
    setBanner('');

    try {
      const res = await uploadBlobInChunks({
        blob: file,
        filename: fileName || file.name,
        declaredMime: file.type || activeVersion?.declared_mime || 'application/octet-stream',
        targetFileId: fileId,
        note: `Uploaded browser-annotated revision (${file.name})`,
        sourceKind: 'browser_upload',
      });
      await handleVersionSaved(res.versionId);
      setBanner(`Uploaded browser-annotated copy as v${res.versionNumber}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to upload annotated version');
    } finally {
      setUploadingBrowserCopy(false);
    }
  };

  const handleBrowserPickerOrInput = async () => {
    if ('showOpenFilePicker' in window) {
      try {
        const picker = window as unknown as {
          showOpenFilePicker: (opts?: unknown) => Promise<Array<{ getFile: () => Promise<File> }>>;
        };
        const [handle] = await picker.showOpenFilePicker({ multiple: false });
        if (handle) {
          const picked = await handle.getFile();
          await handleBrowserAnnotatedUpload(picked);
          return;
        }
      } catch (err) {
        if ((err as Error)?.name === 'AbortError') return;
      }
    }
    browserReuploadRef.current?.click();
  };

  const handleAddComment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canAnnotate || !commentBody.trim() || !activeVersion) return;
    try {
      await api.createAnnotation(fileId, {
        versionId: activeVersion.id,
        kind: 'comment',
        anchorLabel: commentAnchor.trim(),
        body: commentBody.trim(),
      });
      setCommentBody('');
      setCommentAnchor('');
      const annRes = await api.getAnnotations(fileId);
      setAnnotations(annRes.annotations);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to post comment');
    }
  };

  const handleDeleteAnnotation = async (annotationId: string) => {
    try {
      await api.deleteAnnotation(annotationId);
      const annRes = await api.getAnnotations(fileId);
      setAnnotations(annRes.annotations);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete comment');
    }
  };

  const handleRestore = async (versionId: string) => {
    try {
      const res = await api.restoreVersion(fileId, versionId);
      await handleVersionSaved(res.versionId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to restore version');
    }
  };

  const handleRemoveFromStorage = async () => {
    if (
      !window.confirm(
        `Remove "${fileName}" and its version history from VaultDrive storage?\n\nYour original copy in Finder / Files app is NOT touched.`
      )
    ) {
      return;
    }
    try {
      await api.deleteFile(fileId);
      onFileChanged();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to remove file from storage');
    }
  };

  const renderViewer = () => {
    if (loading || !activeVersion) {
      return <div style={{ padding: 24, color: 'var(--text-muted)' }}>Loading secure preview...</div>;
    }

    const ext = getExtension(fileName);
    const mime = activeVersion.declared_mime;

    if (mime === 'application/pdf' || ext === '.pdf') {
      return (
        <PdfAnnotator
          fileId={fileId}
          filename={fileName}
          versionId={activeVersion.id}
          canAnnotate={canAnnotate}
          annotations={annotations}
          onVersionSaved={handleVersionSaved}
          onAnnotationSaved={() => api.getAnnotations(fileId).then((r) => setAnnotations(r.annotations))}
        />
      );
    }

    if (
      (mime.startsWith('image/') && mime !== 'image/svg+xml') ||
      ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif'].includes(ext)
    ) {
      return (
        <ImageAnnotator
          fileId={fileId}
          filename={fileName}
          mimeType={mime}
          versionId={activeVersion.id}
          canAnnotate={canAnnotate}
          onVersionSaved={handleVersionSaved}
          onAnnotationSaved={() => api.getAnnotations(fileId).then((r) => setAnnotations(r.annotations))}
        />
      );
    }

    if (TEXT_EXTENSIONS.has(ext) || mime.startsWith('text/') || mime === 'application/json') {
      return (
        <TextCodeEditor
          fileId={fileId}
          filename={fileName}
          mimeType={mime}
          versionId={activeVersion.id}
          canEdit={canEdit || (canAnnotate && (ext === '.md' || ext === '.txt'))}
          resolvedTheme={resolvedTheme}
          onVersionSaved={handleVersionSaved}
        />
      );
    }

    if (
      ext === '.docx' ||
      ext === '.xlsx' ||
      mime.includes('wordprocessingml') ||
      mime.includes('spreadsheetml')
    ) {
      return (
        <OfficeViewer
          fileId={fileId}
          filename={fileName}
          versionId={activeVersion.id}
          canAnnotate={canAnnotate}
          onVersionSaved={handleVersionSaved}
        />
      );
    }

    return (
      <MediaViewer
        fileId={fileId}
        filename={fileName}
        mimeType={mime}
        detectedMime={activeVersion.detected_mime}
        sha256={activeVersion.blob_hash}
        sizeBytes={activeVersion.size_bytes}
        versionId={activeVersion.id}
        canAnnotate={canAnnotate}
        annotations={annotations}
        onAnnotationSaved={() => api.getAnnotations(fileId).then((r) => setAnnotations(r.annotations))}
      />
    );
  };

  return (
    <div className="studio-backdrop">
      <div className="studio-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
          <strong style={{ fontSize: 15, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {fileName || 'Loading...'}
          </strong>
          {activeVersion && (
            <span className="badge badge-blue">v{activeVersion.version_number}</span>
          )}
          <span className="badge badge-green">{permission}</span>
          {ownerName && (
            <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>by {ownerName}</span>
          )}
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
          {activeVersion && (
            <a
              className="btn btn-sm"
              href={inlineFileUrl(fileId, { versionId: activeVersion.id })}
              target="_blank"
              rel="noopener noreferrer"
              title="Open file directly in a browser tab without saving to disk"
            >
              <ExternalLink size={14} /> Open in Browser Tab
            </a>
          )}

          {canAnnotate && (
            <>
              <input
                ref={browserReuploadRef}
                type="file"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const picked = e.target.files?.[0];
                  if (picked) handleBrowserAnnotatedUpload(picked);
                  e.target.value = '';
                }}
              />
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={uploadingBrowserCopy}
                onClick={handleBrowserPickerOrInput}
                title="If you annotated this file in a browser tab, upload your annotated copy as a new version"
              >
                <Upload size={14} />
                {uploadingBrowserCopy ? 'Uploading...' : 'Upload Browser-Annotated Copy'}
              </button>
            </>
          )}

          {activeVersion && (
            <a
              className="btn btn-sm"
              href={inlineFileUrl(fileId, { versionId: activeVersion.id, download: true })}
              title="Download copy"
            >
              <Download size={14} />
            </a>
          )}

          {canEdit && (
            <button
              className="btn btn-sm btn-danger"
              onClick={handleRemoveFromStorage}
              title="Permanently remove this file from VaultDrive storage (does not touch your Mac/Files app)"
            >
              <Trash2 size={14} /> Remove from Storage
            </button>
          )}

          <button className="btn btn-sm" onClick={onClose} title="Close studio">
            <X size={15} /> Close
          </button>
        </div>
      </div>

      {error && (
        <div className="error-banner" style={{ margin: '8px 20px 0' }}>
          {error}
        </div>
      )}
      {banner && (
        <div className="success-banner" style={{ margin: '8px 20px 0' }}>
          {banner}
        </div>
      )}

      <div className="studio-body">
        <div className="studio-stage">{renderViewer()}</div>

        <div className="studio-sidebar">
          <div className="studio-tabs">
            <button
              className={`studio-tab ${tab === 'comments' ? 'active' : ''}`}
              onClick={() => setTab('comments')}
            >
              <MessageSquare size={12} style={{ marginRight: 4 }} />
              Notes ({annotations.length})
            </button>
            <button
              className={`studio-tab ${tab === 'versions' ? 'active' : ''}`}
              onClick={() => setTab('versions')}
            >
              <History size={12} style={{ marginRight: 4 }} />
              Versions ({versions.length})
            </button>
            <button
              className={`studio-tab ${tab === 'audit' ? 'active' : ''}`}
              onClick={() => setTab('audit')}
            >
              <Shield size={12} style={{ marginRight: 4 }} />
              Audit
            </button>
          </div>

          <div className="studio-sidebar-content">
            {tab === 'comments' && (
              <>
                {canAnnotate && (
                  <form
                    onSubmit={handleAddComment}
                    style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
                  >
                    <input
                      className="input"
                      placeholder="Location / Page / Section (optional)"
                      value={commentAnchor}
                      onChange={(e) => setCommentAnchor(e.target.value)}
                    />
                    <textarea
                      className="input"
                      rows={3}
                      placeholder="Add an annotation note or review comment..."
                      value={commentBody}
                      onChange={(e) => setCommentBody(e.target.value)}
                    />
                    <button
                      className="btn btn-primary btn-sm"
                      type="submit"
                      disabled={!commentBody.trim()}
                    >
                      Post Annotation Note
                    </button>
                  </form>
                )}

                {annotations.length === 0 ? (
                  <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>
                    No annotations yet.
                  </div>
                ) : (
                  annotations.map((ann) => (
                    <div key={ann.id} className="comment-card">
                      <div
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          marginBottom: 4,
                        }}
                      >
                        <strong style={{ fontSize: 12 }}>{ann.author_name}</strong>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          {ann.anchor_label && (
                            <span className="badge badge-amber">{ann.anchor_label}</span>
                          )}
                          {(ann.author_id === currentUser.id || permission === 'owner') && (
                            <button
                              type="button"
                              className="btn btn-sm btn-danger"
                              style={{ padding: '2px 6px' }}
                              onClick={() => handleDeleteAnnotation(ann.id)}
                            >
                              <Trash2 size={11} />
                            </button>
                          )}
                        </div>
                      </div>
                      <div style={{ whiteSpace: 'pre-wrap', lineHeight: 1.4 }}>{ann.body}</div>
                      <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 4 }}>
                        {new Date(ann.created_at).toLocaleString()}
                      </div>
                    </div>
                  ))
                )}
              </>
            )}

            {tab === 'versions' && (
              <>
                {versions.map((ver) => (
                  <div
                    key={ver.id}
                    className="comment-card"
                    style={{
                      borderColor:
                        ver.id === activeVersion?.id ? 'var(--accent)' : 'var(--border)',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
                      <strong>Version v{ver.version_number}</strong>
                      <span className="badge badge-blue">{sourceLabel(ver.source_kind)}</span>
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                      {ver.uploader_name} · {formatBytes(ver.size_bytes)}
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 4 }}>
                      {ver.encrypted === 1 && <span className="badge badge-green">AES-256-GCM</span>}
                      {ver.encoding === 'zstd' && (
                        <span className="badge badge-blue">
                          zstd ({formatBytes(ver.stored_bytes || ver.size_bytes)})
                        </span>
                      )}
                      {ver.mirrored === 1 && <span className="badge badge-amber">Mirrored</span>}
                    </div>
                    {ver.note && (
                      <div style={{ fontSize: 12, marginTop: 4 }}>{ver.note}</div>
                    )}
                    <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 4 }}>
                      {new Date(ver.created_at).toLocaleString()}
                    </div>
                    <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => setActiveVersionId(ver.id)}
                      >
                        {ver.id === activeVersion?.id ? 'Viewing' : 'Preview'}
                      </button>
                      {canAnnotate && ver.id !== versions[0]?.id && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => handleRestore(ver.id)}
                        >
                          <RotateCcw size={12} /> Make Current
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </>
            )}

            {tab === 'audit' && (
              <>
                {audit.map((entry) => (
                  <div key={entry.id} className="comment-card">
                    <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                      <strong>{entry.action}</strong>
                      <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                        {new Date(entry.created_at).toLocaleTimeString()}
                      </span>
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2 }}>
                      {entry.actor_name || 'System'} ({entry.actor_email || '—'})
                    </div>
                  </div>
                ))}
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
