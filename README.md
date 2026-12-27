# VaultDrive — Secure Maximum-Storage & Browser Annotation Vault

A self-hostable, zero-trust file & nested-folder storage vault where owners upload files and folder trees, collaborators log into their own accounts to inspect files inline in the browser without downloading, annotate/edit directly on the site (or upload browser-annotated copies back as new versions), and maximize storage safely with framed encryption at rest, Zstandard compression, deduplication, and zero-disk streaming S3 multipart uploads.

## Key Capabilities

- **Maximum-Scale Pluggable Storage:**
  - **Local Server Disk CAS (`STORAGE_DRIVER=local`):** Streaming chunked uploads (`8 MiB` chunks by default) stored in a deduplicated content-addressed blob store (`data/blobs/`). Identical files or restored versions consume physical space once.
  - **Zero-Disk S3 Streaming (`STORAGE_DRIVER=s3`):** Connects to **Cloudflare R2** (`\$0` egress), **Amazon S3**, **Backblaze B2**, or **self-hosted MinIO** via `@aws-sdk/client-s3` multipart uploads (`UploadPartCommand`), scaling to multi-TB single files without buffering large files on local `tmp/` disk.
  - **Transparent Zstandard (`zstd`) Compression:** Uses Node 24's built-in `node:zlib` `zstd` streams on compressible formats (text, code, JSON, CSV, Markdown, logs, PDFs, Office XML) while keeping seekable media uncompressed for instant `HTTP 206` byte-range playback.
- **Extreme Security & Trust Model:**
  - **Chunked `AES-256-GCM` Encryption at Rest (`64 KiB` Sealed Frames):** Every stored blob on disk or S3 is encrypted with per-blob `HKDF` keys and `64 KiB` authenticated frames (preserving `HTTP 206` random-access seeking and detecting 1-bit tampering/bit-rot), plus HMAC-SHA256 obfuscated blob keys.
  - **TOTP Two-Factor Authentication & Session Control:** RFC 6238 authenticator app 2FA with single-use recovery codes and multi-device session revocation.
  - **Optional ClamAV Malware Hook (`CLAMAV_HOST`):** Streams uploads through `clamd` (`zINSTREAM`) before committing to storage.
  - **XSS-Isolated Inline Viewing:** Serves files with `Content-Disposition: inline`, `X-Content-Type-Options: nosniff`, `HTTP 206` byte ranges, and `Content-Security-Policy` sandboxing (`text/plain` isolation for active `.html`/`.svg`/script uploads + `DOMPurify` + `<iframe sandbox="">`).
  - **Invite-Only Registration & Folder RBAC:** `scrypt` password hashing, `HttpOnly`/`SameSite=Lax` sessions, CSRF same-origin enforcement, recursive folder sharing (`view`, `annotate`, `edit`), immutable version history, and audit logs.
- **Reliability, Redundancy & Self-Healing:**
  - **Optional Dual-Target Mirror (`MIRROR_LOCAL_DIR` / `MIRROR_S3_*`):** Automatically mirrors blobs to a second drive/bucket with automatic read failover and self-healing repair during cryptographic integrity scrubs.
  - **Admin Health & Hot Backups:** Built-in cryptographic blob scrubber (`/api/admin/verify-integrity`) and consistent `VACUUM INTO` SQLite snapshots (`/api/admin/backup-db`).
- **Multi-Format In-Site Annotation & Browser Re-Upload:**
  - **PDF Studio (`pdfjs-dist` + `fabric` + `pdf-lib`):** Draw, highlight, add boxes/circles/text notes, and flatten into a real new PDF version (`v2`, `v3`, ...).
  - **Image Studio (`fabric`):** Brush, highlight, shapes, text labels, opaque redaction blocks, rotation, and saving new PNG/JPEG versions.
  - **Code / Text / Markdown / HTML (`@uiw/react-codemirror` + `marked` + `DOMPurify`):** Syntax-highlighted editing, sanitized Markdown previews, and sandboxed HTML/SVG previews.
  - **Office Files (`mammoth` + `DOMPurify` for `.docx`; `read-excel-file` + `write-excel-file` for `.xlsx`):** Sanitized Word preview and multi-sheet interactive spreadsheet editing.
  - **Media & Universal Notes:** Byte-range `<video>` / `<audio>` playback with clickable timestamped notes, pinned review comments, **Open in Browser Tab**, and **Upload Browser-Annotated Copy**.

## Running Locally

```bash
cp .env.example .env
npm install
npm run dev
```

- Frontend dev server: `http://localhost:5173`
- Backend API server: `http://127.0.0.1:4000`

For production:

```bash
npm run build
NODE_ENV=production npm start
```

## Verification

```bash
npm run typecheck
npm test
npm run build
```
