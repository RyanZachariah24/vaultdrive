import { useEffect, useRef, useState } from 'react';
import { Canvas, Ellipse, FabricImage, IText, PencilBrush, Rect } from 'fabric';
import {
  Circle,
  Eraser,
  Highlighter,
  MousePointer,
  Pen,
  RotateCw,
  Save,
  Square,
  Trash2,
  Type,
} from 'lucide-react';
import { api, inlineFileUrl, uploadBlobInChunks } from '../../api';

type ImageTool = 'select' | 'pen' | 'highlight';

interface Props {
  fileId: string;
  filename: string;
  mimeType: string;
  versionId: string;
  canAnnotate: boolean;
  onVersionSaved: (newVersionId: string) => void;
  onAnnotationSaved: () => void;
}

export function ImageAnnotator({
  fileId,
  filename,
  mimeType,
  versionId,
  canAnnotate,
  onVersionSaved,
  onAnnotationSaved,
}: Props) {
  const canvasElRef = useRef<HTMLCanvasElement | null>(null);
  const fabricRef = useRef<Canvas | null>(null);
  const baseImageRef = useRef<FabricImage | null>(null);

  const [tool, setTool] = useState<ImageTool>('pen');
  const [color, setColor] = useState('#ef4444');
  const [strokeWidth, setStrokeWidth] = useState(4);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [statusMsg, setStatusMsg] = useState('Loading image...');

  useEffect(() => {
    let cancelled = false;
    setError('');
    setStatusMsg('Loading image...');

    (async () => {
      try {
        const img = await FabricImage.fromURL(inlineFileUrl(fileId, { versionId }), {
          crossOrigin: 'anonymous',
        });
        if (cancelled || !canvasElRef.current) return;

        const maxW = 920;
        const maxH = 620;
        const rawW = img.width || 800;
        const rawH = img.height || 600;
        const ratio = Math.min(1, maxW / rawW, maxH / rawH);
        const canvasW = Math.max(240, Math.round(rawW * ratio));
        const canvasH = Math.max(180, Math.round(rawH * ratio));

        fabricRef.current?.dispose();
        const fc = new Canvas(canvasElRef.current, {
          width: canvasW,
          height: canvasH,
          selection: canAnnotate,
        });

        img.set({
          left: canvasW / 2,
          top: canvasH / 2,
          originX: 'center',
          originY: 'center',
          scaleX: ratio,
          scaleY: ratio,
          selectable: false,
          evented: false,
        });

        baseImageRef.current = img;
        fc.add(img);
        fc.sendObjectToBack(img);
        fc.renderAll();

        fabricRef.current = fc;
        setStatusMsg('');
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Unable to load image');
          setStatusMsg('');
        }
      }
    })();

    return () => {
      cancelled = true;
      fabricRef.current?.dispose();
      fabricRef.current = null;
    };
  }, [fileId, versionId, canAnnotate]);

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
        brush.color = 'rgba(250, 204, 21, 0.42)';
        brush.width = Math.max(16, strokeWidth * 4);
      } else {
        brush.color = color;
        brush.width = strokeWidth;
      }
      fc.freeDrawingBrush = brush;
    } else {
      fc.isDrawingMode = false;
    }
  }, [tool, color, strokeWidth, canAnnotate, statusMsg]);

  const addShape = (kind: 'rect' | 'circle' | 'redact' | 'text') => {
    const fc = fabricRef.current;
    if (!fc || !canAnnotate) return;
    setTool('select');
    fc.isDrawingMode = false;

    if (kind === 'rect') {
      const rect = new Rect({
        left: 70,
        top: 70,
        width: 150,
        height: 90,
        fill: 'rgba(59, 130, 246, 0.1)',
        stroke: color,
        strokeWidth,
      });
      fc.add(rect);
      fc.setActiveObject(rect);
    } else if (kind === 'circle') {
      const circle = new Ellipse({
        left: 90,
        top: 90,
        rx: 60,
        ry: 45,
        fill: 'rgba(239, 68, 68, 0.08)',
        stroke: color,
        strokeWidth,
      });
      fc.add(circle);
      fc.setActiveObject(circle);
    } else if (kind === 'redact') {
      const block = new Rect({
        left: 80,
        top: 80,
        width: 160,
        height: 44,
        fill: '#020617',
        stroke: '#334155',
        strokeWidth: 1,
      });
      fc.add(block);
      fc.setActiveObject(block);
    } else {
      const text = new IText('Callout', {
        left: 80,
        top: 80,
        fill: color,
        fontSize: 22,
        fontWeight: 'bold',
      });
      fc.add(text);
      fc.setActiveObject(text);
    }
    fc.renderAll();
  };

  const rotateBase = () => {
    const fc = fabricRef.current;
    const img = baseImageRef.current;
    if (!fc || !img || !canAnnotate) return;
    img.rotate(((img.angle ?? 0) + 90) % 360);
    fc.renderAll();
  };

  const deleteSelected = () => {
    const fc = fabricRef.current;
    if (!fc || !canAnnotate) return;
    for (const obj of fc.getActiveObjects()) {
      if (obj !== baseImageRef.current) {
        fc.remove(obj);
      }
    }
    fc.discardActiveObject();
    fc.renderAll();
  };

  const handleSave = async () => {
    const fc = fabricRef.current;
    if (!fc || !canAnnotate) return;
    setSaving(true);
    setError('');
    setStatusMsg('Saving annotated image as new version...');

    try {
      const outFormat = mimeType === 'image/jpeg' ? 'jpeg' : 'png';
      const dataUrl = fc.toDataURL({ format: outFormat, multiplier: 2, quality: 0.92 });
      const res = await fetch(dataUrl);
      const blob = await res.blob();

      await api.createAnnotation(fileId, {
        versionId,
        kind: 'image_overlay',
        anchorLabel: 'Canvas markup',
        body: 'Saved annotated image version',
        payloadJson: fc.toJSON(),
      });
      onAnnotationSaved();

      const uploaded = await uploadBlobInChunks({
        blob,
        filename,
        declaredMime: outFormat === 'jpeg' ? 'image/jpeg' : 'image/png',
        targetFileId: fileId,
        note: 'In-site image annotation',
        sourceKind: 'in_site_edit',
      });

      setStatusMsg(`Saved as v${uploaded.versionNumber}`);
      onVersionSaved(uploaded.versionId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save image');
      setStatusMsg('');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      {canAnnotate && (
        <div className="annotator-toolbar">
          <button
            className={`btn btn-sm ${tool === 'select' ? 'btn-primary' : ''}`}
            onClick={() => setTool('select')}
          >
            <MousePointer size={14} /> Select
          </button>
          <button
            className={`btn btn-sm ${tool === 'pen' ? 'btn-primary' : ''}`}
            onClick={() => setTool('pen')}
          >
            <Pen size={14} /> Draw
          </button>
          <button
            className={`btn btn-sm ${tool === 'highlight' ? 'btn-primary' : ''}`}
            onClick={() => setTool('highlight')}
          >
            <Highlighter size={14} /> Highlight
          </button>
          <button className="btn btn-sm" onClick={() => addShape('rect')}>
            <Square size={14} /> Box
          </button>
          <button className="btn btn-sm" onClick={() => addShape('circle')}>
            <Circle size={14} /> Circle
          </button>
          <button className="btn btn-sm" onClick={() => addShape('text')}>
            <Type size={14} /> Text
          </button>
          <button className="btn btn-sm" onClick={() => addShape('redact')} title="Opaque Redact Block">
            <Eraser size={14} /> Redact
          </button>
          <button className="btn btn-sm" onClick={rotateBase} title="Rotate 90°">
            <RotateCw size={14} /> Rotate
          </button>

          <input
            type="color"
            value={color}
            onChange={(e) => setColor(e.target.value)}
            style={{ width: 28, height: 28, padding: 0, border: 'none', background: 'none' }}
          />
          <select
            className="btn btn-sm"
            value={strokeWidth}
            onChange={(e) => setStrokeWidth(Number(e.target.value))}
          >
            <option value={2}>Thin</option>
            <option value={4}>Medium</option>
            <option value={8}>Thick</option>
          </select>

          <button className="btn btn-sm btn-danger" onClick={deleteSelected}>
            <Trash2 size={14} />
          </button>

          <button
            className="btn btn-sm btn-success"
            style={{ marginLeft: 'auto' }}
            disabled={saving}
            onClick={handleSave}
          >
            <Save size={14} /> {saving ? 'Saving...' : 'Save New Image Version'}
          </button>
        </div>
      )}

      {error && <div className="error-banner" style={{ margin: 10 }}>{error}</div>}
      {statusMsg && !error && (
        <div style={{ padding: '6px 14px', fontSize: 12, color: 'var(--info-text)', background: 'rgba(59,130,246,0.08)' }}>
          {statusMsg}
        </div>
      )}

      <div className="canvas-viewport">
        <div style={{ border: '1px solid var(--border)', borderRadius: 8, overflow: 'hidden' }}>
          <canvas ref={canvasElRef} />
        </div>
      </div>
    </div>
  );
}
