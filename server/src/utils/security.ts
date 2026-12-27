import path from 'node:path';

const DANGEROUS_INLINE_MIMES = new Set([
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
  'application/javascript',
  'text/javascript',
  'application/ecmascript',
  'application/x-msdownload',
  'application/x-sh',
  'application/x-executable',
]);

const EXTENSION_MIME_MAP: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain',
  '.log': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.ts': 'text/plain',
  '.tsx': 'text/plain',
  '.js': 'text/plain',
  '.jsx': 'text/plain',
  '.py': 'text/plain',
  '.css': 'text/css',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.xml': 'application/xml',
  '.yaml': 'text/plain',
  '.yml': 'text/plain',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
};

export function sanitizeSegment(rawName: string): string | null {
  const cleaned = rawName.replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') return null;
  if (cleaned.includes('/') || cleaned.includes('\\')) return null;
  return cleaned.slice(0, 255);
}

export function parseRelativePathSegments(relativePath: string): string[] | null {
  if (!relativePath.trim()) return [];
  const normalized = relativePath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!normalized) return [];
  const rawParts = normalized.split('/');
  const cleanParts: string[] = [];
  for (const part of rawParts) {
    const clean = sanitizeSegment(part);
    if (!clean) return null;
    cleanParts.push(clean);
  }
  return cleanParts;
}

export function resolveSafeMime(
  filename: string,
  detectedMime: string | undefined,
  declaredMime: string | undefined
): { effectiveMime: string; detectedMime: string; isActiveScriptRisk: boolean } {
  const ext = path.extname(filename).toLowerCase();
  const extMime = EXTENSION_MIME_MAP[ext];
  const cleanDetected = detectedMime?.toLowerCase().trim() || '';
  const cleanDeclared = declaredMime?.toLowerCase().trim() || '';

  // Magic bytes always override disguised extensions for binary types
  let effectiveMime = 'application/octet-stream';
  if (cleanDetected && cleanDetected !== 'application/octet-stream') {
    // Office files are ZIP containers by magic bytes; preserve OOXML type when detected as zip
    if (
      cleanDetected === 'application/zip' &&
      (ext === '.docx' || ext === '.xlsx') &&
      extMime
    ) {
      effectiveMime = extMime;
    } else {
      effectiveMime = cleanDetected;
    }
  } else if (extMime) {
    effectiveMime = extMime;
  } else if (cleanDeclared && cleanDeclared.startsWith('text/')) {
    effectiveMime = 'text/plain';
  }

  const isActiveScriptRisk =
    DANGEROUS_INLINE_MIMES.has(effectiveMime) ||
    DANGEROUS_INLINE_MIMES.has(cleanDeclared) ||
    ext === '.html' ||
    ext === '.htm' ||
    ext === '.svg';

  return {
    effectiveMime,
    detectedMime: cleanDetected || effectiveMime,
    isActiveScriptRisk,
  };
}

export function encodeContentDispositionFilename(filename: string): string {
  const asciiFallback = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const utf8Encoded = encodeURIComponent(filename);
  return `inline; filename="${asciiFallback}"; filename*=UTF-8''${utf8Encoded}`;
}

export function parseByteRange(
  rangeHeader: string | undefined,
  totalBytes: number
): { start: number; end: number } | 'invalid' | null {
  if (!rangeHeader) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (!match) return 'invalid';

  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return 'invalid';

  let start: number;
  let end: number;

  if (!rawStart) {
    const suffixLength = Number(rawEnd);
    if (!Number.isFinite(suffixLength) || suffixLength <= 0) return 'invalid';
    start = Math.max(0, totalBytes - suffixLength);
    end = totalBytes - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Number(rawEnd) : totalBytes - 1;
  }

  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    end >= totalBytes ||
    start > end
  ) {
    return 'invalid';
  }

  return { start, end };
}
