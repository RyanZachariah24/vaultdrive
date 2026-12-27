import { useEffect, useRef, useState } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import { PDFDocument } from 'pdf-lib';
import { Canvas, Ellipse, IText, PencilBrush, Rect } from 'fabric';
import {
  Circle,
  Highlighter,
  MousePointer,
  Pen,
  Save,
  Square,
  Trash2,
  Type,
  ZoomIn,
  ZoomOut,
  ChevronLeft,
  ChevronRight,
} from 'lucide-react';
import { api, inlineFileUrl, uploadBlobInChunks } from '../../api';
import type { AnnotationRecord } from '../../types';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  'pdfjs-dist/build/pdf.worker.min.mjs',
  import.meta.url
).toString();

type PdfTool = 'select' | 'pen' | 'highlight' | 'rect' | 'circle' | 'text';

interface Props {
  fileId: string;
  filename: string;
  versionId: string;
  canAnnotate: boolean;
  annotations: AnnotationRecord[];
  onVersionSaved: (newVersionId: string) => void;
  onAnnotationSaved: () => void;
}

interface PageDraft {
  json: Record<string, unknown>;
  pngDataUrl: string;
  width: number;
  height: number;
}

export function PdfAnnotator({
  fileId,
  filename,
  versionId,
  canAnnotate,
  annotations,
  onVersionSaved,
  onAnnotationSaved,
}: Props) {
  const bgCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const overlayElRef = useRef<HTMLCanvasElement | null>(null);
  const fabricRef = useRef<Canvas | null>(null);
  const pdfDocRef = useRef<pdfjsLib.PDFDocumentProxy | null>(null);
  const rawBytesRef = useRef<Uint8Array | null>(null);
  const pageDraftsRef = useRef<Record<number, PageDraft>>({});

  const [numPages, setNumPages] = useState(0);
  const [pageNumber, setPageNumber] = useState(1);
  const [scale, setScale] = useState(1.25);
  const [tool, setTool] = useState<PdfTool>('pen');
  const [color, setColor] = useState('#ef4444');
  const [strokeWidth, setStrokeWidth] = useState(3);
  const [statusMsg, setStatusMsg] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  // Load latest saved PDF overlay drafts if present
  useEffect(() => {
    const latestOverlay = [...annotations]
      .reverse()
      .find((a) => a.kind === 'pdf_overlay' && a.version_id === versionId);
    if (latestOverlay) {
      try {
        const parsed = JSON.parse(latestOverlay.payload_json) as {
          pages?: Record<string, PageDraft>;
        };
        if (parsed.pages) {
          const mapped: Record<number, PageDraft> = {};
          for (const [k, v] of Object.entries(parsed.pages)) {
            mapped[Number(k)] = v;
          }
          pageDraftsRef.current = mapped;
        }
      } catch {
        // ignore malformed overlay
      }
    } else {
      pageDraftsRef.current = {};
    }
  }, [annotations, versionId]);

  useEffect(() => {
    let cancelled = false;
    setError('');
    setStatusMsg('Loading PDF inline...');

    (async () => {
      try {
        const res = await fetch(inlineFileUrl(fileId, { versionId }), {
          credentials: 'same-origin',
        });
        if (!res.ok) throw new Error(`Failed to load PDF (${res.status})`);
        const buffer = await res.arrayBuffer();
        if (cancelled) return;

        const bytes = new Uint8Array(buffer);
        rawBytesRef.current = bytes;

        const loadingTask = pdfjsLib.getDocument({ data: bytes.slice() });
        const pdf = await loadingTask.promise;
        if (cancelled) {
          await pdf.destroy();
          return;
        }
        pdfDocRef.current = pdf;
        setNumPages(pdf.numPages);
        setPageNumber(1);
        setStatusMsg('');
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Unable to render PDF');
          setStatusMsg('');
        }
      }
    })();

    return () => {
      cancelled = true;
      fabricRef.current?.dispose();
      fabricRef.current = null;
      pdfDocRef.current?.destroy().catch(() => undefined);
      pdfDocRef.current = null;
    };
  }, [fileId, versionId]);

  const snapshotCurrentPageDraft = (pg: number) => {
    const fc = fabricRef.current;
    if (!fc) return;
    const objects = fc.getObjects();
    if (objects.length === 0) {
      delete pageDraftsRef.current[pg];
      return;
    }
    pageDraftsRef.current[pg] = {
      json: fc.toJSON() as Record<string, unknown>,
      pngDataUrl: fc.toDataURL({ format: 'png', multiplier: 1 }),
      width: fc.getWidth(),
      height: fc.getHeight(),
    };
  };

  useEffect(() => {
    const pdf = pdfDocRef.current;
    if (!pdf || numPages === 0) return;

    let cancelled = false;
    (async () => {
      const page = await pdf.getPage(pageNumber);
      if (cancelled) return;

      const viewport = page.getViewport({ scale });
      const bgCanvas = bgCanvasRef.current;
      const overlayEl = overlayElRef.current;
      if (!bgCanvas || !overlayEl) return;

      bgCanvas.width = Math.floor(viewport.width);
      bgCanvas.height = Math.floor(viewport.height);

      const ctx = bgCanvas.getContext('2d');
      if (!ctx) return;

      await page.render({ canvasContext: ctx, viewport }).promise;
      if (cancelled) return;

      if (fabricRef.current) {
        fabricRef.current.dispose();
        fabricRef.current = null;
      }

      const fc = new Canvas(overlayEl, {
        width: bgCanvas.width,
        height: bgCanvas.height,
        selection: canAnnotate,
      });

      const savedDraft = pageDraftsRef.current[pageNumber];
      if (savedDraft?.json) {
        await fc.loadFromJSON(savedDraft.json);
        if (savedDraft.width && savedDraft.width !== bgCanvas.width) {
          const ratio = bgCanvas.width / savedDraft.width;
          for (const obj of fc.getObjects()) {
            obj.scaleX = (obj.scaleX ?? 1) * ratio;
            obj.scaleY = (obj.scaleY ?? 1) * ratio;
            obj.left = (obj.left ?? 0) * ratio;
            obj.top = (obj.top ?? 0) * ratio;
            obj.setCoords();
          }
        }
        fc.renderAll();
      }

      if (!canAnnotate) {
        for (const obj of fc.getObjects()) {
          obj.selectable = false;
          obj.evented = false;
        }
      }

      fabricRef.current = fc;
    })();

    return () => {
      cancelled = true;
    };
  }, [pageNumber, scale, numPages, canAnnotate]);

  // Apply selected tool & brush properties to Fabric canvas
  useEffect(() => {
    const fc = fabricRef.current;
    if (!fc) return;

    if (!canAnnotate) {
      fc.isDrawingMode = false;
      return;
    }

    if (tool === 'pen' || tool === 'highlight') {
      fc.isDrawingMode = true;
      const brush = new PencilBrush(fc);
      if (tool === 'highlight') {
        brush.color = 'rgba(250, 204, 21, 0.38)';
        brush.width = Math.max(14, strokeWidth * 4);
      } else {
        brush.color = color;
        brush.width = strokeWidth;
      }
      fc.freeDrawingBrush = brush;
    } else {
      fc.isDrawingMode = false;
    }
  }, [tool, color, strokeWidth, canAnnotate, pageNumber, scale]);

  const addShape = (shapeType: 'rect' | 'circle' | 'text') => {
    const fc = fabricRef.current;
    if (!fc || !canAnnotate) return;
    setTool('select');
    fc.isDrawingMode = false;

    if (shapeType === 'rect') {
      const rect = new Rect({
        left: 80,
        top: 80,
        width: 140,
        height: 80,
        fill: 'rgba(59, 130, 246, 0.12)',
        stroke: color,
        strokeWidth,
      });
      fc.add(rect);
      fc.setActiveObject(rect);
    } else if (shapeType === 'circle') {
      const circle = new Ellipse({
        left: 100,
        top: 100,
        rx: 60,
        ry: 40,
        fill: 'rgba(239, 68, 68, 0.08)',
        stroke: color,
        strokeWidth,
      });
      fc.add(circle);
      fc.setActiveObject(circle);
    } else {
      const text = new IText('Annotation note', {
        left: 90,
        top: 90,
        fill: color,
        fontSize: 20,
        fontWeight: 'bold',
      });
      fc.add(text);
      fc.setActiveObject(text);
    }
    fc.renderAll();
  };

  const deleteSelected = () => {
    const fc = fabricRef.current;
    if (!fc || !canAnnotate) return;
    for (const obj of fc.getActiveObjects()) {
      fc.remove(obj);
    }
    fc.discardActiveObject();
    fc.renderAll();
  };

  const changePage = (nextPage: number) => {
    if (nextPage < 1 || nextPage > numPages || nextPage === pageNumber) return;
    snapshotCurrentPageDraft(pageNumber);
    setPageNumber(nextPage);
  };

  const handleSaveAnnotatedPdf = async () => {
    if (!rawBytesRef.current || !canAnnotate) return;
    setSaving(true);
    setError('');
    setStatusMsg('Flattening annotations into new PDF version...');

    try {
      snapshotCurrentPageDraft(pageNumber);
      const drafts = pageDraftsRef.current;
      const editedPages = Object.keys(drafts).map(Number);

      if (editedPages.length === 0) {
        setError('Add at least one drawing, highlight, shape, or text annotation before saving.');
        setSaving(false);
        setStatusMsg('');
        return;
      }

      // 1. Persist editable non-destructive JSON overlay
      await api.createAnnotation(fileId, {
        versionId,
        kind: 'pdf_overlay',
        anchorLabel: `${editedPages.length} annotated page(s)`,
        body: `PDF annotations across page(s): ${editedPages.sort((a, b) => a - b).join(', ')}`,
        payloadJson: { pages: drafts },
      });
      onAnnotationSaved();

      // 2. Flatten transparent overlay PNGs directly into real PDF bytes via pdf-lib
      const pdfDoc = await PDFDocument.load(rawBytesRef.current);
      const pages = pdfDoc.getPages();

      for (const pgNum of editedPages) {
        const draft = drafts[pgNum];
        const pdfPage = pages[pgNum - 1];
        if (!draft?.pngDataUrl || !pdfPage) continue;

        const pngRes = await fetch(draft.pngDataUrl);
        const pngBytes = await pngRes.arrayBuffer();
        const embeddedPng = await pdfDoc.embedPng(pngBytes);
        const { width, height } = pdfPage.getSize();
        pdfPage.drawImage(embeddedPng, {
          x: 0,
          y: 0,
          width,
          height,
        });
      }

      const modifiedPdfBytes = await pdfDoc.save();
      const blob = new Blob([modifiedPdfBytes.slice().buffer], { type: 'application/pdf' });

      const uploaded = await uploadBlobInChunks({
        blob,
        filename,
        declaredMime: 'application/pdf',
        targetFileId: fileId,
        note: `In-site PDF annotation (${editedPages.length} page(s))`,
        sourceKind: 'in_site_edit',
      });

      setStatusMsg(`Saved as v${uploaded.versionNumber}`);
      onVersionSaved(uploaded.versionId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save annotated PDF');
      setStatusMsg('');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      <div className="annotator-toolbar">
        <button
          className="btn btn-sm"
          disabled={pageNumber <= 1}
          onClick={() => changePage(pageNumber - 1)}
        >
          <ChevronLeft size={14} />
        </button>
        <span style={{ fontSize: 12, minWidth: 74, textAlign: 'center' }}>
          Page {pageNumber} / {numPages || '–'}
        </span>
        <button
          className="btn btn-sm"
          disabled={pageNumber >= numPages}
          onClick={() => changePage(pageNumber + 1)}
        >
          <ChevronRight size={14} />
        </button>

        <button className="btn btn-sm" onClick={() => setScale((s) => Math.max(0.6, s - 0.2))}>
          <ZoomOut size={14} />
        </button>
        <span style={{ fontSize: 12 }}>{Math.round(scale * 100)}%</span>
        <button className="btn btn-sm" onClick={() => setScale((s) => Math.min(2.5, s + 0.2))}>
          <ZoomIn size={14} />
        </button>

        {canAnnotate && (
          <>
            <span style={{ width: 1, height: 20, background: 'var(--border)', margin: '0 4px' }} />
            <button
              className={`btn btn-sm ${tool === 'select' ? 'btn-primary' : ''}`}
              onClick={() => setTool('select')}
              title="Select / Move"
            >
              <MousePointer size={14} /> Select
            </button>
            <button
              className={`btn btn-sm ${tool === 'pen' ? 'btn-primary' : ''}`}
              onClick={() => setTool('pen')}
              title="Freehand Pen"
            >
              <Pen size={14} /> Draw
            </button>
            <button
              className={`btn btn-sm ${tool === 'highlight' ? 'btn-primary' : ''}`}
              onClick={() => setTool('highlight')}
              title="Highlighter"
            >
              <Highlighter size={14} /> Highlight
            </button>
            <button className="btn btn-sm" onClick={() => addShape('rect')} title="Add Box">
              <Square size={14} /> Box
            </button>
            <button className="btn btn-sm" onClick={() => addShape('circle')} title="Add Circle">
              <Circle size={14} /> Circle
            </button>
            <button className="btn btn-sm" onClick={() => addShape('text')} title="Add Text Note">
              <Type size={14} /> Text
            </button>

            <input
              type="color"
              value={color}
              onChange={(e) => setColor(e.target.value)}
              title="Ink color"
              style={{ width: 28, height: 28, padding: 0, border: 'none', background: 'none' }}
            />
            <select
              className="btn btn-sm"
              value={strokeWidth}
              onChange={(e) => setStrokeWidth(Number(e.target.value))}
              title="Stroke width"
            >
              <option value={2}>Thin</option>
              <option value={4}>Medium</option>
              <option value={8}>Thick</option>
            </select>

            <button className="btn btn-sm btn-danger" onClick={deleteSelected} title="Delete selected">
              <Trash2 size={14} />
            </button>

            <button
              className="btn btn-sm btn-success"
              style={{ marginLeft: 'auto' }}
              disabled={saving}
              onClick={handleSaveAnnotatedPdf}
            >
              <Save size={14} /> {saving ? 'Saving...' : 'Save New PDF Version'}
            </button>
          </>
        )}
      </div>

      {error && <div className="error-banner" style={{ margin: 10 }}>{error}</div>}
      {statusMsg && !error && (
        <div style={{ padding: '6px 14px', fontSize: 12, color: 'var(--info-text)', background: 'rgba(59,130,246,0.08)' }}>
          {statusMsg}
        </div>
      )}

      <div className="canvas-viewport">
        <div className="pdf-page-stack">
          <canvas ref={bgCanvasRef} style={{ display: 'block' }} />
          <div className="pdf-overlay-layer">
            <canvas ref={overlayElRef} />
          </div>
        </div>
      </div>
    </div>
  );
}
