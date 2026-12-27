import React, { useRef, useState } from 'react';
import { Clock, FileCheck, MessageSquarePlus } from 'lucide-react';
import { api, formatBytes, inlineFileUrl } from '../../api';
import type { AnnotationRecord } from '../../types';

interface Props {
  fileId: string;
  filename: string;
  mimeType: string;
  detectedMime: string;
  sha256: string;
  sizeBytes: number;
  versionId: string;
  canAnnotate: boolean;
  annotations: AnnotationRecord[];
  onAnnotationSaved: () => void;
}

function formatSeconds(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function MediaViewer({
  fileId,
  filename,
  mimeType,
  detectedMime,
  sha256,
  sizeBytes,
  versionId,
  canAnnotate,
  annotations,
  onAnnotationSaved,
}: Props) {
  const mediaRef = useRef<HTMLVideoElement | HTMLAudioElement | null>(null);
  const [noteText, setNoteText] = useState('');
  const [saving, setSaving] = useState(false);

  const isVideo = mimeType.startsWith('video/');
  const isAudio = mimeType.startsWith('audio/');
  const url = inlineFileUrl(fileId, { versionId });

  const timestampNotes = annotations.filter(
    (a) => a.kind === 'timestamp_note' && a.version_id === versionId
  );

  const handlePinTimestamp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canAnnotate || !noteText.trim()) return;
    setSaving(true);
    try {
      const currentTime = mediaRef.current?.currentTime ?? 0;
      await api.createAnnotation(fileId, {
        versionId,
        kind: 'timestamp_note',
        anchorLabel: formatSeconds(currentTime),
        body: noteText.trim(),
        payloadJson: { seconds: currentTime },
      });
      setNoteText('');
      onAnnotationSaved();
    } finally {
      setSaving(false);
    }
  };

  const jumpTo = (payloadJson: string) => {
    try {
      const parsed = JSON.parse(payloadJson) as { seconds?: number };
      if (typeof parsed.seconds === 'number' && mediaRef.current) {
        mediaRef.current.currentTime = parsed.seconds;
        mediaRef.current.play().catch(() => undefined);
      }
    } catch {
      // ignore
    }
  };

  if (!isVideo && !isAudio) {
    return (
      <div style={{ padding: 32, maxWidth: 640, margin: '40px auto' }}>
        <div
          style={{
            background: 'var(--bg-elevated)',
            border: '1px solid var(--border)',
            borderRadius: 12,
            padding: 24,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12 }}>
            <FileCheck size={22} color="#10b981" />
            <h3 style={{ margin: 0 }}>{filename}</h3>
          </div>
          <p style={{ fontSize: 13, color: 'var(--text-muted)', lineHeight: 1.5 }}>
            This file format is verified and stored safely in VaultDrive without executing active
            code. You can attach pinned annotations/comments in the right sidebar, open the raw
            sandboxed stream in a browser tab, or upload a revised version.
          </p>
          <div style={{ fontSize: 12, display: 'grid', gap: 6, marginTop: 14 }}>
            <div>
              <strong>Size:</strong> {formatBytes(sizeBytes)}
            </div>
            <div>
              <strong>Verified MIME (magic bytes):</strong> {detectedMime}
            </div>
            <div style={{ wordBreak: 'break-all' }}>
              <strong>SHA-256 Checksum:</strong> <code>{sha256}</code>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div style={{ padding: 24, display: 'flex', flexDirection: 'column', gap: 16, flex: 1 }}>
      {isVideo ? (
        <video
          ref={mediaRef as React.RefObject<HTMLVideoElement>}
          src={url}
          controls
          style={{ width: '100%', maxHeight: 520, borderRadius: 10, background: '#000' }}
        />
      ) : (
        <audio
          ref={mediaRef as React.RefObject<HTMLAudioElement>}
          src={url}
          controls
          style={{ width: '100%' }}
        />
      )}

      {canAnnotate && (
        <form onSubmit={handlePinTimestamp} style={{ display: 'flex', gap: 8 }}>
          <input
            className="input"
            placeholder="Pin an annotation at the current playback timestamp..."
            value={noteText}
            onChange={(e) => setNoteText(e.target.value)}
          />
          <button className="btn btn-primary" type="submit" disabled={saving || !noteText.trim()}>
            <MessageSquarePlus size={15} /> Pin Timestamp
          </button>
        </form>
      )}

      {timestampNotes.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          {timestampNotes.map((note) => (
            <button
              key={note.id}
              type="button"
              className="btn btn-sm"
              onClick={() => jumpTo(note.payload_json)}
            >
              <Clock size={13} color="var(--info-text)" />
              <strong>{note.anchor_label}</strong> {note.body}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
