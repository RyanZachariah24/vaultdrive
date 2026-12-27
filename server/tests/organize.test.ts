import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildApp } from '../src/index.js';
import type { AppConfig } from '../src/config.js';

function makeConfig(tempDir: string): AppConfig {
  const masterKey = crypto.createHash('sha256').update('organize-test-key').digest();
  return {
    port: 0,
    host: '127.0.0.1',
    nodeEnv: 'test',
    isProd: false,
    dataDir: tempDir,
    sessionSecret: 'organize-session-secret-at-least-32-chars',
    encryptionEnabled: true,
    compressionEnabled: true,
    masterKey,
    masterKeyFingerprint: crypto.createHash('sha256').update(masterKey).digest('hex').slice(0, 12),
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

function extractCookie(header: string | string[] | undefined): string {
  const arr = Array.isArray(header) ? header : header ? [header] : [];
  const hit = arr.find((v) => v.startsWith('vaultdrive_session='));
  assert.ok(hit, 'Missing session cookie');
  return hit.split(';')[0];
}

test('Folder tree, bulk move (cycle & collision guards), and auto-sort into category folders', async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vd-organize-'));
  const config = makeConfig(rootDir);
  const { app, db } = await buildApp({
    config,
    dbPath: path.join(rootDir, 'org.db'),
    enableStaticClient: false,
  });

  t.after(async () => {
    await app.close();
    await db.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  const reg = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email: 'org@vault.test', name: 'Organizer', password: 'StrongPassword!1' },
  });
  assert.equal(reg.statusCode, 201);
  const cookie = extractCookie(reg.headers['set-cookie']);

  const upload = async (filename: string, declaredMime: string, folderId: string | null = null) => {
    const buf = Buffer.from(`sample content for ${filename}`);
    const init = await app.inject({
      method: 'POST',
      url: '/api/uploads/init',
      headers: { cookie },
      payload: { filename, declaredMime, totalBytes: buf.length, targetFolderId: folderId },
    });
    assert.equal(init.statusCode, 201);
    const upId = init.json().uploadId as string;
    await app.inject({
      method: 'POST',
      url: `/api/uploads/${upId}/chunk`,
      headers: { cookie, 'content-type': 'application/octet-stream', 'x-chunk-offset': '0' },
      payload: buf,
    });
    const done = await app.inject({
      method: 'POST',
      url: `/api/uploads/${upId}/complete`,
      headers: { cookie },
      payload: {},
    });
    assert.equal(done.statusCode, 201);
    return done.json().fileId as string;
  };

  // Create folders: parentA -> childA, and destB
  const fA = (
    await app.inject({
      method: 'POST',
      url: '/api/folders',
      headers: { cookie },
      payload: { name: 'Projects', parentId: null },
    })
  ).json().folder.id as string;

  const fChild = (
    await app.inject({
      method: 'POST',
      url: '/api/folders',
      headers: { cookie },
      payload: { name: 'Q4', parentId: fA },
    })
  ).json().folder.id as string;

  const fB = (
    await app.inject({
      method: 'POST',
      url: '/api/folders',
      headers: { cookie },
      payload: { name: 'Archive', parentId: null },
    })
  ).json().folder.id as string;

  // Verify folder tree paths
  const treeRes = await app.inject({
    method: 'GET',
    url: '/api/folders/tree',
    headers: { cookie },
  });
  assert.equal(treeRes.statusCode, 200);
  const paths = (treeRes.json().folders as Array<{ path: string }>).map((f) => f.path);
  assert.deepEqual(paths, ['Archive', 'Projects', 'Projects / Q4']);

  // Cycle guard: cannot move Projects into Projects/Q4 or itself
  const cycleRes = await app.inject({
    method: 'POST',
    url: '/api/vault/move',
    headers: { cookie },
    payload: { folderIds: [fA], targetFolderId: fChild },
  });
  assert.equal(cycleRes.statusCode, 400);

  // Move file into Archive
  const reportId = await upload('report.pdf', 'application/pdf');
  const moveOk = await app.inject({
    method: 'POST',
    url: '/api/vault/move',
    headers: { cookie },
    payload: { fileIds: [reportId], targetFolderId: fB },
  });
  assert.equal(moveOk.statusCode, 200);
  assert.equal(moveOk.json().movedFiles, 1);

  // Collision guard: upload another report.pdf at root, moving into Archive returns 409
  const dupReportId = await upload('report.pdf', 'application/pdf');
  const collision = await app.inject({
    method: 'POST',
    url: '/api/vault/move',
    headers: { cookie },
    payload: { fileIds: [dupReportId], targetFolderId: fB },
  });
  assert.equal(collision.statusCode, 409);

  // Move Q4 folder under Archive
  const moveFolderOk = await app.inject({
    method: 'POST',
    url: '/api/vault/move',
    headers: { cookie },
    payload: { folderIds: [fChild], targetFolderId: fB },
  });
  assert.equal(moveFolderOk.statusCode, 200);
  assert.equal(moveFolderOk.json().movedFolders, 1);

  // Auto-sort root files into category folders (reusing existing lowercase "images" folder)
  const existingImages = (
    await app.inject({
      method: 'POST',
      url: '/api/folders',
      headers: { cookie },
      payload: { name: 'images', parentId: null },
    })
  ).json().folder.id as string;
  await upload('photo.png', 'image/png', existingImages);
  await upload('photo.png', 'image/png'); // duplicate -> should be skipped!
  await upload('banner.jpg', 'image/jpeg');
  await upload('budget.csv', 'text/csv');
  await upload('notes.txt', 'text/plain');
  await upload('bundle.zip', 'application/zip');

  const sortRes = await app.inject({
    method: 'POST',
    url: '/api/folders/auto-sort',
    headers: { cookie },
    payload: { parentFolderId: null },
  });
  assert.equal(sortRes.statusCode, 200);
  const sortJson = sortRes.json();
  assert.equal(sortJson.moved, 5); // report.pdf, banner.jpg, budget.csv, notes.txt, bundle.zip
  assert.equal(sortJson.skipped, 1); // duplicate photo.png kept safely at root
  assert.equal(sortJson.categories.Images, 1);
  assert.equal(sortJson.categories.Documents, 1);
  assert.equal(sortJson.categories.Spreadsheets, 1);
  assert.equal(sortJson.categories['Code & Text'], 1);
  assert.equal(sortJson.categories.Archives, 1);
  // Existing "images" folder reused instead of creating duplicate "Images"
  assert.equal(sortJson.foldersCreated, 4);

  // Bulk remove from storage: selecting both Archive folder AND report.pdf inside it
  const removeRes = await app.inject({
    method: 'POST',
    url: '/api/vault/remove',
    headers: { cookie },
    payload: { folderIds: [fB], fileIds: [reportId] },
  });
  assert.equal(removeRes.statusCode, 200);
  assert.equal(removeRes.json().removedFolders, 1);
  assert.equal(removeRes.json().removedFiles, 0); // already cascaded inside Archive
  assert.equal(removeRes.json().freedBytes, 0); // dupReportId still shares the deduplicated blob!
  const checkAfterRemove = await app.inject({
    method: 'GET',
    url: `/api/files/${reportId}`,
    headers: { cookie },
  });
  assert.equal(checkAfterRemove.statusCode, 403);

  // Removing the final copy (dupReportId) frees the underlying blob bytes from storage
  const removeLast = await app.inject({
    method: 'DELETE',
    url: `/api/files/${dupReportId}`,
    headers: { cookie },
  });
  assert.equal(removeLast.statusCode, 200);
  assert.ok(removeLast.json().freedBytes > 0);
});
