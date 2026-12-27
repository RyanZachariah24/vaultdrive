import { useEffect, useMemo, useState } from 'react';
import CodeMirror from '@uiw/react-codemirror';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';
import { html } from '@codemirror/lang-html';
import { css } from '@codemirror/lang-css';
import { python } from '@codemirror/lang-python';
import { oneDark } from '@codemirror/theme-one-dark';
import DOMPurify from 'dompurify';
import { marked } from 'marked';
import { Eye, Code, Save } from 'lucide-react';
import { inlineFileUrl, uploadBlobInChunks } from '../../api';
import type { ResolvedTheme } from '../../theme';

interface Props {
  fileId: string;
  filename: string;
  mimeType: string;
  versionId: string;
  canEdit: boolean;
  resolvedTheme: ResolvedTheme;
  onVersionSaved: (newVersionId: string) => void;
}

export function TextCodeEditor({
  fileId,
  filename,
  mimeType,
  versionId,
  canEdit,
  resolvedTheme,
  onVersionSaved,
}: Props) {
  const [content, setContent] = useState('');
  const [original, setOriginal] = useState('');
  const [viewMode, setViewMode] = useState<'edit' | 'preview'>('edit');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const lower = filename.toLowerCase();
  const isMarkdown = lower.endsWith('.md') || lower.endsWith('.markdown');
  const isHtmlOrSvg = lower.endsWith('.html') || lower.endsWith('.htm') || lower.endsWith('.svg');

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');

    fetch(inlineFileUrl(fileId, { versionId, rawText: true }), { credentials: 'same-origin' })
      .then(async (res) => {
        if (!res.ok) throw new Error(`Failed to fetch text (${res.status})`);
        return res.text();
      })
      .then((txt) => {
        if (!cancelled) {
          setContent(txt);
          setOriginal(txt);
        }
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Unable to load text');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [fileId, versionId]);

  const extensions = useMemo(() => {
    if (lower.endsWith('.ts') || lower.endsWith('.tsx')) {
      return [javascript({ jsx: true, typescript: true })];
    }
    if (lower.endsWith('.js') || lower.endsWith('.jsx')) {
      return [javascript({ jsx: true })];
    }
    if (lower.endsWith('.json')) return [json()];
    if (isMarkdown) return [markdown()];
    if (isHtmlOrSvg) return [html()];
    if (lower.endsWith('.css')) return [css()];
    if (lower.endsWith('.py')) return [python()];
    return [];
  }, [lower, isMarkdown, isHtmlOrSvg]);

  const sanitizedMarkdownHtml = useMemo(() => {
    if (!isMarkdown) return '';
    const rawHtml = marked.parse(content, { async: false }) as string;
    return DOMPurify.sanitize(rawHtml);
  }, [content, isMarkdown]);

  const handleSave = async () => {
    if (!canEdit) return;
    setSaving(true);
    setError('');
    try {
      const blob = new Blob([content], { type: mimeType || 'text/plain; charset=utf-8' });
      const uploaded = await uploadBlobInChunks({
        blob,
        filename,
        declaredMime: mimeType || 'text/plain',
        targetFileId: fileId,
        note: 'In-site text/code edit',
        sourceKind: 'in_site_edit',
      });
      setOriginal(content);
      onVersionSaved(uploaded.versionId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save text version');
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return <div style={{ padding: 24, color: 'var(--text-muted)' }}>Loading file content...</div>;
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      <div className="annotator-toolbar">
        <span className="badge">{isHtmlOrSvg ? 'XSS-Isolated Source Editor' : 'Code & Text Studio'}</span>

        {(isMarkdown || isHtmlOrSvg) && (
          <>
            <button
              className={`btn btn-sm ${viewMode === 'edit' ? 'btn-primary' : ''}`}
              onClick={() => setViewMode('edit')}
            >
              <Code size={14} /> Source
            </button>
            <button
              className={`btn btn-sm ${viewMode === 'preview' ? 'btn-primary' : ''}`}
              onClick={() => setViewMode('preview')}
            >
              <Eye size={14} /> Safe Preview
            </button>
          </>
        )}

        {canEdit && (
          <button
            className="btn btn-sm btn-success"
            style={{ marginLeft: 'auto' }}
            disabled={saving || content === original}
            onClick={handleSave}
          >
            <Save size={14} /> {saving ? 'Saving...' : 'Save New Version'}
          </button>
        )}
      </div>

      {error && <div className="error-banner" style={{ margin: 10 }}>{error}</div>}

      {viewMode === 'preview' && isMarkdown ? (
        <div
          className="docx-paper"
          style={{ width: '100%' }}
          dangerouslySetInnerHTML={{ __html: sanitizedMarkdownHtml }}
        />
      ) : viewMode === 'preview' && isHtmlOrSvg ? (
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', padding: 16 }}>
          <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 8 }}>
            Rendered inside a zero-privilege sandboxed iframe (scripts and same-origin access disabled).
          </div>
          <iframe
            title="Sandboxed HTML/SVG Preview"
            sandbox=""
            srcDoc={content}
            style={{ flex: 1, background: '#fff', border: '1px solid var(--border)', borderRadius: 8 }}
          />
        </div>
      ) : (
        <div style={{ flex: 1, overflow: 'auto' }}>
          <CodeMirror
            value={content}
            height="100%"
            theme={resolvedTheme === 'dark' ? oneDark : 'light'}
            extensions={extensions}
            editable={canEdit}
            onChange={(val) => setContent(val)}
          />
        </div>
      )}
    </div>
  );
}
