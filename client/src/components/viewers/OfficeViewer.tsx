import { useEffect, useState } from 'react';
import mammoth from 'mammoth';
import DOMPurify from 'dompurify';
import readXlsxFile, { readSheetNames } from 'read-excel-file';
import writeXlsxFile, { type SheetData } from 'write-excel-file';
import { Plus, Save } from 'lucide-react';
import { inlineFileUrl, uploadBlobInChunks } from '../../api';

interface Props {
  fileId: string;
  filename: string;
  versionId: string;
  canAnnotate: boolean;
  onVersionSaved: (newVersionId: string) => void;
}

type CellVal = string | number | boolean | Date | null;

export function OfficeViewer({
  fileId,
  filename,
  versionId,
  canAnnotate,
  onVersionSaved,
}: Props) {
  const lower = filename.toLowerCase();
  const isDocx = lower.endsWith('.docx');
  const isXlsx = lower.endsWith('.xlsx');

  const [docxHtml, setDocxHtml] = useState('');
  const [sheets, setSheets] = useState<Array<{ name: string; rows: string[][] }>>([]);
  const [activeSheet, setActiveSheet] = useState(0);
  const [dirty, setDirty] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    setDirty(false);

    (async () => {
      try {
        const res = await fetch(inlineFileUrl(fileId, { versionId }), {
          credentials: 'same-origin',
        });
        if (!res.ok) throw new Error(`Failed to fetch document (${res.status})`);
        const buffer = await res.arrayBuffer();
        if (cancelled) return;

        if (isDocx) {
          const result = await mammoth.convertToHtml({ arrayBuffer: buffer });
          if (!cancelled) {
            setDocxHtml(DOMPurify.sanitize(result.value));
          }
        } else if (isXlsx) {
          const sheetNames = await readSheetNames(buffer);
          const parsedSheets: Array<{ name: string; rows: string[][] }> = [];

          for (const sheetName of sheetNames) {
            const rawRows = (await readXlsxFile(buffer, { sheet: sheetName })) as CellVal[][];
            const maxCols = Math.max(
              5,
              ...rawRows.map((r) => r.length)
            );
            const normalized = rawRows.map((r) =>
              Array.from({ length: maxCols }, (_, idx) => {
                const cell = r[idx];
                if (cell === null || cell === undefined) return '';
                if (cell instanceof Date) return cell.toISOString().slice(0, 10);
                return String(cell);
              })
            );
            if (normalized.length === 0) {
              normalized.push(Array.from({ length: maxCols }, () => ''));
            }
            parsedSheets.push({ name: sheetName, rows: normalized });
          }

          if (!cancelled) {
            setSheets(parsedSheets);
            setActiveSheet(0);
          }
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Unable to parse Office file');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [fileId, versionId, isDocx, isXlsx]);

  const updateCell = (rIdx: number, cIdx: number, value: string) => {
    if (!canAnnotate) return;
    setSheets((prev) =>
      prev.map((s, sIdx) =>
        sIdx !== activeSheet
          ? s
          : {
              ...s,
              rows: s.rows.map((row, rowIndex) =>
                rowIndex !== rIdx
                  ? row
                  : row.map((cell, colIndex) => (colIndex === cIdx ? value : cell))
              ),
            }
      )
    );
    setDirty(true);
  };

  const addRow = () => {
    if (!canAnnotate) return;
    setSheets((prev) =>
      prev.map((s, sIdx) => {
        if (sIdx !== activeSheet) return s;
        const cols = s.rows[0]?.length || 5;
        return { ...s, rows: [...s.rows, Array.from({ length: cols }, () => '')] };
      })
    );
    setDirty(true);
  };

  const handleSaveXlsx = async () => {
    if (!canAnnotate || sheets.length === 0) return;
    setSaving(true);
    setError('');
    try {
      const sheetDataList: SheetData[] = sheets.map((sheet) =>
        sheet.rows.map((row) =>
          row.map((val) => {
            if (val === '') return null;
            const num = Number(val);
            if (!Number.isNaN(num) && val.trim() !== '') {
              return { type: Number, value: num };
            }
            return { type: String, value: val };
          })
        )
      );

      const blob = await writeXlsxFile(sheetDataList, {
        sheets: sheets.map((s) => s.name),
      });

      const uploaded = await uploadBlobInChunks({
        blob,
        filename,
        declaredMime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        targetFileId: fileId,
        note: 'In-site spreadsheet edit',
        sourceKind: 'in_site_edit',
      });

      setDirty(false);
      onVersionSaved(uploaded.versionId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save spreadsheet');
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return <div style={{ padding: 24, color: 'var(--text-muted)' }}>Parsing Office document...</div>;
  }

  if (error) {
    return <div className="error-banner" style={{ margin: 16 }}>{error}</div>;
  }

  if (isDocx) {
    return (
      <div style={{ flex: 1, overflow: 'auto', padding: 16 }}>
        <div style={{ maxWidth: 820, margin: '0 auto 10px', fontSize: 12, color: 'var(--text-muted)' }}>
          Sanitized inline Word preview (use Pinned Comments on the right or Upload Revised Version above to annotate).
        </div>
        <div className="docx-paper" dangerouslySetInnerHTML={{ __html: docxHtml }} />
      </div>
    );
  }

  const currentSheet = sheets[activeSheet];
  const colCount = currentSheet?.rows[0]?.length || 0;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      <div className="annotator-toolbar">
        {sheets.map((s, idx) => (
          <button
            key={s.name}
            className={`btn btn-sm ${idx === activeSheet ? 'btn-primary' : ''}`}
            onClick={() => setActiveSheet(idx)}
          >
            {s.name}
          </button>
        ))}

        {canAnnotate && (
          <>
            <button className="btn btn-sm" onClick={addRow}>
              <Plus size={14} /> Add Row
            </button>
            <button
              className="btn btn-sm btn-success"
              style={{ marginLeft: 'auto' }}
              disabled={saving || !dirty}
              onClick={handleSaveXlsx}
            >
              <Save size={14} /> {saving ? 'Saving...' : 'Save Spreadsheet Version'}
            </button>
          </>
        )}
      </div>

      <div className="xlsx-grid-wrap">
        {currentSheet && (
          <table className="xlsx-grid">
            <thead>
              <tr>
                <th>#</th>
                {Array.from({ length: colCount }, (_, cIdx) => (
                  <th key={cIdx}>{String.fromCharCode(65 + (cIdx % 26))}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {currentSheet.rows.map((row, rIdx) => (
                <tr key={rIdx}>
                  <td style={{ padding: '4px 8px', textAlign: 'center', color: 'var(--text-muted)' }}>
                    {rIdx + 1}
                  </td>
                  {row.map((val, cIdx) => (
                    <td key={cIdx}>
                      <input
                        className="xlsx-cell-input"
                        value={val}
                        readOnly={!canAnnotate}
                        onChange={(e) => updateCell(rIdx, cIdx, e.target.value)}
                      />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
