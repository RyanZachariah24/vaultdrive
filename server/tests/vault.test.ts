import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import test from 'node:test';
import { buildApp } from '../src/index.js';
import type { AppConfig } from '../src/config.js';
import { deriveBlobStorageHash } from '../src/storage/cryptoStorage.js';

function makeTestConfig(tempDir: string): AppConfig {
  const masterKey = crypto.createHash('sha256').update('vaultdrive-test-master-key').digest();
  return {
    port: 0,
    host: '127.0.0.1',
    nodeEnv: 'test',
    isProd: false,
    dataDir: tempDir,
    sessionSecret: 'test-secret-key-at-least-32-characters-long',
    encryptionEnabled: true,
    compressionEnabled: true,
    masterKey,
    masterKeyFingerprint: 'testkey12345',
    registrationMode: 'invite',
    storageDriver: 'local',
    s3DirectPresigned: false,
    maxChunkBytes: 1024 * 1024,
    s3: {
      region: 'auto',
      bucket: '',
      accessKeyId: '',
      secretAccessKey: '',
      forcePathStyle: true,
    },
    mirror: {},
    clamav: { port: 3310 },
  };
}

function extractSessionCookie(setCookieHeader: string | string[] | undefined): string {
  const arr = Array.isArray(setCookieHeader) ? setCookieHeader : setCookieHeader ? [setCookieHeader] : [];
  const raw = arr.find((c) => c.startsWith('vaultdrive_session='));
  assert.ok(raw, 'Expected vaultdrive_session cookie');
  return raw.split(';')[0];
}

test('VaultDrive end-to-end security, deduplication, folder upload, inline streaming, and versioning', async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultdrive-test-'));
  const config = makeTestConfig(tempDir);
  const { app, db } = await buildApp({
    config,
    dbPath: path.join(tempDir, 'test.db'),
    enableStaticClient: false,
  });

  t.after(async () => {
    await app.close();
    await db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  // 1. Bootstrap admin & invite enforcement
  const ownerReg = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: {
      email: 'owner@example.com',
      name: 'Vault Owner',
      password: 'strongpassword123',
    },
  });
  assert.equal(ownerReg.statusCode, 201);
  assert.equal(ownerReg.json().user.role, 'admin');
  const ownerCookie = extractSessionCookie(ownerReg.headers['set-cookie']);

  // Second user without invite should fail with 403
  const uninvitedReg = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: {
      email: 'collab@example.com',
      name: 'Collaborator',
      password: 'strongpassword123',
    },
  });
  assert.equal(uninvitedReg.statusCode, 403);

  // Admin creates invite for collaborator + a view-only user
  const inviteRes = await app.inject({
    method: 'POST',
    url: '/api/invites',
    headers: { cookie: ownerCookie },
    payload: { email: 'collab@example.com', ttlHours: 24 },
  });
  assert.equal(inviteRes.statusCode, 201);
  const inviteCode = inviteRes.json().inviteCode;

  const collabReg = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: {
      email: 'collab@example.com',
      name: 'Collaborator',
      password: 'strongpassword123',
      inviteCode,
    },
  });
  assert.equal(collabReg.statusCode, 201);
  assert.equal(collabReg.json().user.role, 'member');
  const collabCookie = extractSessionCookie(collabReg.headers['set-cookie']);

  // CSRF check blocks mismatched Origin on state-changing POST
  const csrfBlocked = await app.inject({
    method: 'POST',
    url: '/api/folders',
    headers: {
      cookie: ownerCookie,
      host: 'localhost:4000',
      origin: 'https://evil.example.net',
    },
    payload: { name: 'BadOrigin' },
  });
  assert.equal(csrfBlocked.statusCode, 403);

  // 2. Path traversal prevention on upload init
  const traversalAttempt = await app.inject({
    method: 'POST',
    url: '/api/uploads/init',
    headers: { cookie: ownerCookie },
    payload: {
      filename: 'secret.txt',
      relativePath: '../outside/escape',
      totalBytes: 5,
    },
  });
  assert.equal(traversalAttempt.statusCode, 400);

  // 3. Nested folder chunked upload + SHA-256 deduplication
  const pdfPayload = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');
  const uploadChunked = async (
    cookie: string,
    opts: {
      filename: string;
      relativePath?: string;
      declaredMime?: string;
      targetFileId?: string;
      sourceKind?: 'upload' | 'in_site_edit' | 'browser_upload';
      data: Buffer;
    }
  ) => {
    const init = await app.inject({
      method: 'POST',
      url: '/api/uploads/init',
      headers: { cookie },
      payload: {
        filename: opts.filename,
        relativePath: opts.relativePath || '',
        declaredMime: opts.declaredMime || 'application/octet-stream',
        totalBytes: opts.data.length,
        targetFileId: opts.targetFileId ?? null,
        sourceKind: opts.sourceKind || 'upload',
      },
    });
    assert.equal(init.statusCode, 201);
    const { uploadId } = init.json();

    const mid = Math.ceil(opts.data.length / 2);
    const c1 = await app.inject({
      method: 'POST',
      url: `/api/uploads/${uploadId}/chunk`,
      headers: {
        cookie,
        'content-type': 'application/octet-stream',
        'x-chunk-offset': '0',
      },
      payload: opts.data.subarray(0, mid),
    });
    assert.equal(c1.statusCode, 200);

    const c2 = await app.inject({
      method: 'POST',
      url: `/api/uploads/${uploadId}/chunk`,
      headers: {
        cookie,
        'content-type': 'application/octet-stream',
        'x-chunk-offset': String(mid),
      },
      payload: opts.data.subarray(mid),
    });
    assert.equal(c2.statusCode, 200);

    const done = await app.inject({
      method: 'POST',
      url: `/api/uploads/${uploadId}/complete`,
      headers: { cookie },
      payload: {},
    });
    assert.equal(done.statusCode, 201);
    return done.json();
  };

  const firstPdf = await uploadChunked(ownerCookie, {
    filename: 'contract.pdf',
    relativePath: 'ClientDocs/2026',
    declaredMime: 'application/pdf',
    data: pdfPayload,
  });
  assert.equal(firstPdf.versionNumber, 1);
  assert.equal(firstPdf.mimeType, 'application/pdf');

  // Upload identical bytes into another folder -> deduplicates physically!
  const dupPdf = await uploadChunked(ownerCookie, {
    filename: 'contract-copy.pdf',
    relativePath: 'Backups',
    declaredMime: 'application/pdf',
    data: pdfPayload,
  });
  assert.equal(dupPdf.sha256, firstPdf.sha256);

  const vaultOwner = await app.inject({
    method: 'GET',
    url: '/api/vault',
    headers: { cookie: ownerCookie },
  });
  assert.equal(vaultOwner.statusCode, 200);
  const stats = vaultOwner.json().storageStats;
  assert.equal(stats.uniqueBlobs, 1);
  assert.equal(stats.totalVersions, 2);
  assert.equal(stats.logicalBytes, pdfPayload.length * 2);
  assert.equal(stats.rawUniqueBytes, pdfPayload.length);
  assert.equal(stats.dedupSavedBytes, pdfPayload.length);

  // 4. Collaborator cannot view before sharing
  const unsharedRead = await app.inject({
    method: 'GET',
    url: `/api/files/${firstPdf.fileId}/inline`,
    headers: { cookie: collabCookie },
  });
  assert.equal(unsharedRead.statusCode, 403);

  // Owner shares root folder 'ClientDocs' with 'annotate' permission
  const clientDocsFolder = vaultOwner
    .json()
    .rootFolders.find((f: { name: string }) => f.name === 'ClientDocs');
  assert.ok(clientDocsFolder);

  const shareRes = await app.inject({
    method: 'POST',
    url: '/api/shares',
    headers: { cookie: ownerCookie },
    payload: {
      resourceType: 'folder',
      resourceId: clientDocsFolder.id,
      targetEmail: 'collab@example.com',
      permission: 'annotate',
    },
  });
  assert.equal(shareRes.statusCode, 201);

  // Collaborator opens file inline without downloading + checks HTTP 206 Range streaming
  const inlineFull = await app.inject({
    method: 'GET',
    url: `/api/files/${firstPdf.fileId}/inline`,
    headers: { cookie: collabCookie },
  });
  assert.equal(inlineFull.statusCode, 200);
  assert.match(String(inlineFull.headers['content-disposition']), /^inline;/);
  assert.equal(inlineFull.headers['x-content-type-options'], 'nosniff');
  assert.match(String(inlineFull.headers['content-security-policy']), /sandbox/);

  const inlineRange = await app.inject({
    method: 'GET',
    url: `/api/files/${firstPdf.fileId}/inline`,
    headers: { cookie: collabCookie, range: 'bytes=0-7' },
  });
  assert.equal(inlineRange.statusCode, 206);
  assert.equal(inlineRange.body, '%PDF-1.4');

  // Collaborator posts annotation AND uploads browser-annotated revision v2
  const annRes = await app.inject({
    method: 'POST',
    url: `/api/files/${firstPdf.fileId}/annotations`,
    headers: { cookie: collabCookie },
    payload: {
      kind: 'comment',
      anchorLabel: 'Page 1',
      body: 'Highlighted clause 3',
    },
  });
  assert.equal(annRes.statusCode, 201);

  const revisedPdf = Buffer.from('%PDF-1.4\n% annotated in browser\n%%EOF\n');
  const v2 = await uploadChunked(collabCookie, {
    filename: 'contract.pdf',
    targetFileId: firstPdf.fileId,
    declaredMime: 'application/pdf',
    sourceKind: 'browser_upload',
    data: revisedPdf,
  });
  assert.equal(v2.versionNumber, 2);

  // Original v1 remains intact & readable
  const v1Inline = await app.inject({
    method: 'GET',
    url: `/api/files/${firstPdf.fileId}/inline?versionId=${firstPdf.versionId}`,
    headers: { cookie: ownerCookie },
  });
  assert.equal(v1Inline.statusCode, 200);
  assert.equal(v1Inline.rawPayload.toString(), pdfPayload.toString());

  // 5. XSS isolation for malicious uploaded HTML file
  const htmlUpload = await uploadChunked(ownerCookie, {
    filename: 'evil.html',
    declaredMime: 'text/html',
    data: Buffer.from('<script>alert(document.cookie)</script>'),
  });
  const htmlInline = await app.inject({
    method: 'GET',
    url: `/api/files/${htmlUpload.fileId}/inline`,
    headers: { cookie: ownerCookie },
  });
  assert.equal(htmlInline.statusCode, 200);
  assert.equal(htmlInline.headers['content-type'], 'text/plain; charset=utf-8');
  assert.equal(htmlInline.headers['x-content-type-options'], 'nosniff');
  assert.match(String(htmlInline.headers['content-security-policy']), /sandbox/);

  // 6. Downgrade collaborator to 'view' only -> annotations & edits must be blocked
  const viewOnlyShare = await app.inject({
    method: 'POST',
    url: '/api/shares',
    headers: { cookie: ownerCookie },
    payload: {
      resourceType: 'folder',
      resourceId: clientDocsFolder.id,
      targetEmail: 'collab@example.com',
      permission: 'view',
    },
  });
  assert.equal(viewOnlyShare.statusCode, 201);

  const deniedAnn = await app.inject({
    method: 'POST',
    url: `/api/files/${firstPdf.fileId}/annotations`,
    headers: { cookie: collabCookie },
    payload: { kind: 'comment', body: 'Should fail' },
  });
  assert.equal(deniedAnn.statusCode, 403);

  const deniedRevInit = await app.inject({
    method: 'POST',
    url: '/api/uploads/init',
    headers: { cookie: collabCookie },
    payload: {
      filename: 'contract.pdf',
      targetFileId: firstPdf.fileId,
      sourceKind: 'browser_upload',
      totalBytes: 10,
    },
  });
  assert.equal(deniedRevInit.statusCode, 403);

  // 7. Logout revokes session token
  const logoutRes = await app.inject({
    method: 'POST',
    url: '/api/auth/logout',
    headers: { cookie: collabCookie },
  });
  assert.equal(logoutRes.statusCode, 200);

  const afterLogout = await app.inject({
    method: 'GET',
    url: '/api/vault',
    headers: { cookie: collabCookie },
  });
  assert.equal(afterLogout.statusCode, 401);

  // 8. Delete one deduplicated copy keeps blob alive; deleting remaining copy removes blob
  const delDup = await app.inject({
    method: 'DELETE',
    url: `/api/files/${dupPdf.fileId}`,
    headers: { cookie: ownerCookie },
  });
  assert.equal(delDup.statusCode, 200);

  const storageHash = deriveBlobStorageHash(config.masterKey, firstPdf.sha256);
  const blobPath = path.join(
    tempDir,
    'blobs',
    storageHash.slice(0, 2),
    storageHash.slice(2, 4),
    storageHash
  );
  assert.equal(fs.existsSync(blobPath), true);

  const delFirst = await app.inject({
    method: 'DELETE',
    url: `/api/files/${firstPdf.fileId}`,
    headers: { cookie: ownerCookie },
  });
  assert.equal(delFirst.statusCode, 200);
  assert.equal(fs.existsSync(blobPath), false);
});

