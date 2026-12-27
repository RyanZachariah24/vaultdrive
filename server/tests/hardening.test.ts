import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { S3Client } from '@aws-sdk/client-s3';
import { buildApp } from '../src/index.js';
import type { AppConfig } from '../src/config.js';
import { deriveBlobStorageHash } from '../src/storage/cryptoStorage.js';
import { UnifiedStorageDriver } from '../src/storage/storage.js';
import { computeTotpCode } from '../src/auth/totp.js';

function makeHardenedConfig(tempDir: string, mirrorDir?: string): AppConfig {
  const masterKey = crypto.createHash('sha256').update('hardened-master-key').digest();
  return {
    port: 0,
    host: '127.0.0.1',
    nodeEnv: 'test',
    isProd: false,
    dataDir: tempDir,
    sessionSecret: 'hardened-session-secret-at-least-32-chars',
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
    mirror: mirrorDir ? { localDir: mirrorDir } : {},
    clamav: { port: 3310 },
  };
}

function extractCookie(header: string | string[] | undefined): string {
  const arr = Array.isArray(header) ? header : header ? [header] : [];
  const hit = arr.find((v) => v.startsWith('vaultdrive_session='));
  assert.ok(hit, 'Missing session cookie');
  return hit.split(';')[0];
}

test('AES-256-GCM multi-frame encryption, HTTP 206 seeking, zstd compression, mirror failover, 2FA TOTP, and SQLite backup', async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vd-hardening-'));
  const dataDir = path.join(rootDir, 'primary');
  const mirrorDir = path.join(rootDir, 'mirror');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(mirrorDir, { recursive: true });

  const config = makeHardenedConfig(dataDir, mirrorDir);
  const { app, db } = await buildApp({
    config,
    dbPath: path.join(dataDir, 'vault.db'),
    enableStaticClient: false,
  });

  t.after(async () => {
    await app.close();
    await db.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  // 1. Register admin + enable TOTP 2FA + test login MFA + recovery code
  const reg = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: {
      email: 'admin@vault.test',
      name: 'Vault Admin',
      password: 'VeryStrongPassword!99',
    },
  });
  assert.equal(reg.statusCode, 201);
  let cookie = extractCookie(reg.headers['set-cookie']);

  const setup2fa = await app.inject({
    method: 'POST',
    url: '/api/auth/2fa/setup',
    headers: { cookie },
    payload: {},
  });
  assert.equal(setup2fa.statusCode, 200);
  const { secret, otpauthUri } = setup2fa.json();
  assert.ok(otpauthUri.startsWith('otpauth://totp/'));

  const validTotp = computeTotpCode(secret, Math.floor(Date.now() / 1000 / 30));
  const enable2fa = await app.inject({
    method: 'POST',
    url: '/api/auth/2fa/enable',
    headers: { cookie },
    payload: { secret, code: validTotp },
  });
  assert.equal(enable2fa.statusCode, 200);
  const recoveryCodes = enable2fa.json().recoveryCodes as string[];
  assert.equal(recoveryCodes.length, 8);

  // Login requires MFA challenge
  const loginRes = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email: 'admin@vault.test', password: 'VeryStrongPassword!99' },
  });
  assert.equal(loginRes.statusCode, 200);
  assert.equal(loginRes.json().mfaRequired, true);
  const mfaToken = loginRes.json().mfaToken as string;

  const badMfa = await app.inject({
    method: 'POST',
    url: '/api/auth/login/mfa',
    payload: { mfaToken, code: '000000' },
  });
  // Only test guaranteed rejection unless 000000 happened to match current TOTP
  if (validTotp !== '000000') {
    assert.equal(badMfa.statusCode, 401);
  }

  // Redeem single-use recovery code
  const mfaOk = await app.inject({
    method: 'POST',
    url: '/api/auth/login/mfa',
    payload: { mfaToken, code: recoveryCodes[0] },
  });
  assert.equal(mfaOk.statusCode, 200);
  const secondCookie = extractCookie(mfaOk.headers['set-cookie']);

  // Revoke other sessions keeps secondCookie active and invalidates first cookie
  const revokeOthers = await app.inject({
    method: 'DELETE',
    url: '/api/auth/sessions/others',
    headers: { cookie: secondCookie },
  });
  assert.equal(revokeOthers.statusCode, 200);

  const oldSessionCheck = await app.inject({
    method: 'GET',
    url: '/api/vault',
    headers: { cookie },
  });
  assert.equal(oldSessionCheck.statusCode, 401);
  cookie = secondCookie;

  // 2. Upload 150 KiB incompressible random binary (spans 3 x 64 KiB AES-256-GCM frames)
  const binaryPayload = crypto.randomBytes(150 * 1024);
  const initBin = await app.inject({
    method: 'POST',
    url: '/api/uploads/init',
    headers: { cookie },
    payload: {
      filename: 'video-clip.mp4',
      declaredMime: 'video/mp4',
      totalBytes: binaryPayload.length,
    },
  });
  assert.equal(initBin.statusCode, 201);
  const binUploadId = initBin.json().uploadId;

  const chunkBin = await app.inject({
    method: 'POST',
    url: `/api/uploads/${binUploadId}/chunk`,
    headers: { cookie, 'content-type': 'application/octet-stream', 'x-chunk-offset': '0' },
    payload: binaryPayload,
  });
  assert.equal(chunkBin.statusCode, 200);

  const doneBin = await app.inject({
    method: 'POST',
    url: `/api/uploads/${binUploadId}/complete`,
    headers: { cookie },
    payload: {},
  });
  assert.equal(doneBin.statusCode, 201);
  assert.equal(doneBin.json().encrypted, true);
  assert.equal(doneBin.json().encoding, 'none');

  // Verify random-access HTTP 206 byte-range across 64 KiB frame boundary [65530..65550]
  const crossBoundary = await app.inject({
    method: 'GET',
    url: `/api/files/${doneBin.json().fileId}/inline`,
    headers: { cookie, range: 'bytes=65530-65550' },
  });
  assert.equal(crossBoundary.statusCode, 206);
  assert.deepEqual(crossBoundary.rawPayload, binaryPayload.subarray(65530, 65551));

  // Verify raw disk file does NOT contain plaintext bytes
  const storageHash = deriveBlobStorageHash(config.masterKey, doneBin.json().sha256);
  const primaryBlobPath = path.join(
    dataDir,
    'blobs',
    storageHash.slice(0, 2),
    storageHash.slice(2, 4),
    storageHash
  );
  const rawCipher = fs.readFileSync(primaryBlobPath);
  assert.equal(rawCipher.subarray(0, 4).toString('ascii'), 'VDF1');
  assert.equal(rawCipher.includes(binaryPayload.subarray(0, 64)), false);

  // 3. Bit-rot simulation on primary blob -> automatic failover read from mirror + self-healing scrubber
  rawCipher[60] ^= 0xff; // flip 1 byte in frame 0 ciphertext!
  fs.writeFileSync(primaryBlobPath, rawCipher);

  const failoverRead = await app.inject({
    method: 'GET',
    url: `/api/files/${doneBin.json().fileId}/inline`,
    headers: { cookie },
  });
  assert.equal(failoverRead.statusCode, 200);
  assert.deepEqual(failoverRead.rawPayload, binaryPayload);

  const scrub = await app.inject({
    method: 'POST',
    url: '/api/admin/verify-integrity',
    headers: { cookie },
    payload: {},
  });
  assert.equal(scrub.statusCode, 200);
  assert.equal(scrub.json().repairedFromMirror, 1);

  const scrubAfterRepair = await app.inject({
    method: 'POST',
    url: '/api/admin/verify-integrity',
    headers: { cookie },
    payload: {},
  });
  assert.equal(scrubAfterRepair.statusCode, 200);
  assert.equal(scrubAfterRepair.json().healthy, 1);
  assert.equal(scrubAfterRepair.json().corrupted, 0);

  // 4. Zstandard compression + encryption on repetitive JSON document
  const textPayload = Buffer.from(
    JSON.stringify(
      Array.from({ length: 400 }, (_, i) => ({
        index: i,
        status: 'verified-trusted-vault-record',
        notes: 'Repeated document telemetry block for zstd compression verification',
      }))
    )
  );
  const initTxt = await app.inject({
    method: 'POST',
    url: '/api/uploads/init',
    headers: { cookie },
    payload: {
      filename: 'dataset.json',
      declaredMime: 'application/json',
      totalBytes: textPayload.length,
    },
  });
  const txtUploadId = initTxt.json().uploadId;
  await app.inject({
    method: 'POST',
    url: `/api/uploads/${txtUploadId}/chunk`,
    headers: { cookie, 'content-type': 'application/octet-stream', 'x-chunk-offset': '0' },
    payload: textPayload,
  });
  const doneTxt = await app.inject({
    method: 'POST',
    url: `/api/uploads/${txtUploadId}/complete`,
    headers: { cookie },
    payload: {},
  });
  assert.equal(doneTxt.statusCode, 201);
  assert.equal(doneTxt.json().encoding, 'zstd');
  assert.ok(doneTxt.json().storedBytes < textPayload.length * 0.25);

  const txtRead = await app.inject({
    method: 'GET',
    url: `/api/files/${doneTxt.json().fileId}/inline`,
    headers: { cookie },
  });
  assert.equal(txtRead.statusCode, 200);
  assert.deepEqual(txtRead.rawPayload, textPayload);

  // 5. SQLite Hot Backup (VACUUM INTO) produces valid SQLite database passing integrity_check
  const backupRes = await app.inject({
    method: 'GET',
    url: '/api/admin/backup-db',
    headers: { cookie },
  });
  assert.equal(backupRes.statusCode, 200);
  const backupPath = path.join(rootDir, 'downloaded-backup.db');
  fs.writeFileSync(backupPath, backupRes.rawPayload);
  const backupDb = new DatabaseSync(backupPath);
  const integrity = backupDb.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
  assert.equal(integrity.integrity_check, 'ok');
  backupDb.close();
});

test('Zero-disk S3 streaming multipart encrypts & deduplicates without touching local temp disk', async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vd-s3-stream-'));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const s3Objects = new Map<string, Buffer>();
  const multipartInFlight = new Map<string, { key: string; parts: Map<number, Buffer> }>();
  const sentCommands: string[] = [];

  const originalSend = S3Client.prototype.send;
  S3Client.prototype.send = (async function (command: unknown) {
    const cmdName = (command as { constructor: { name: string } }).constructor.name;
    sentCommands.push(cmdName);
    const input = (command as { input: Record<string, unknown> }).input;

    if (cmdName === 'CreateMultipartUploadCommand') {
      const uploadId = `s3-mp-${multipartInFlight.size + 1}`;
      multipartInFlight.set(uploadId, { key: String(input.Key), parts: new Map() });
      return { UploadId: uploadId };
    }
    if (cmdName === 'UploadPartCommand') {
      const mp = multipartInFlight.get(String(input.UploadId))!;
      mp.parts.set(Number(input.PartNumber), Buffer.from(input.Body as Buffer));
      return { ETag: `"etag-${input.PartNumber}"` };
    }
    if (cmdName === 'CompleteMultipartUploadCommand') {
      const mp = multipartInFlight.get(String(input.UploadId))!;
      const ordered = [...mp.parts.entries()].sort((a, b) => a[0] - b[0]).map((p) => p[1]);
      s3Objects.set(mp.key, Buffer.concat(ordered));
      return {};
    }
    if (cmdName === 'HeadObjectCommand') {
      const key = String(input.Key);
      if (!s3Objects.has(key)) throw new Error('NotFound');
      return { ContentLength: s3Objects.get(key)!.length };
    }
    if (cmdName === 'CopyObjectCommand') {
      const copySource = String(input.CopySource);
      const srcKey = copySource.slice(copySource.indexOf('/') + 1);
      s3Objects.set(String(input.Key), Buffer.from(s3Objects.get(srcKey)!));
      return {};
    }
    if (cmdName === 'DeleteObjectCommand') {
      s3Objects.delete(String(input.Key));
      return {};
    }
    if (cmdName === 'GetObjectCommand') {
      const buf = s3Objects.get(String(input.Key))!;
      const rangeStr = input.Range ? String(input.Range) : '';
      let slice = buf;
      if (rangeStr.startsWith('bytes=')) {
        const [s, e] = rangeStr.slice(6).split('-').map(Number);
        slice = buf.subarray(s, e + 1);
      }
      const { Readable } = await import('node:stream');
      return { Body: Readable.from([slice]), ContentLength: slice.length };
    }
    throw new Error(`Unexpected S3 command: ${cmdName}`);
  }) as typeof S3Client.prototype.send;

  t.after(() => {
    S3Client.prototype.send = originalSend;
  });

  const config: AppConfig = {
    ...makeHardenedConfig(rootDir),
    storageDriver: 's3',
    s3: {
      region: 'auto',
      bucket: 'test-bucket',
      accessKeyId: 'test-key',
      secretAccessKey: 'test-secret',
      forcePathStyle: true,
    },
  };

  const driver = new UnifiedStorageDriver(config);
  assert.equal(driver.supportsZeroDiskStreaming(), true);

  // 6 MiB payload spans 2 S3 multipart parts (>5 MiB first part)
  const payload = crypto.randomBytes(6 * 1024 * 1024);
  const handle = await driver.startZeroDiskUpload('up-1', payload.length);
  await handle.pushChunk(payload.subarray(0, 3 * 1024 * 1024));
  await handle.pushChunk(payload.subarray(3 * 1024 * 1024));
  const committed = await handle.complete('archive.bin', 'application/octet-stream');

  assert.equal(committed.sizeBytes, payload.length);
  assert.equal(committed.encrypted, true);
  assert.ok(sentCommands.includes('CreateMultipartUploadCommand'));
  assert.ok(sentCommands.includes('UploadPartCommand'));
  assert.ok(sentCommands.includes('CompleteMultipartUploadCommand'));
  assert.ok(sentCommands.includes('CopyObjectCommand'));
  assert.equal(s3Objects.has('staging/up-1'), false);
  assert.equal(s3Objects.has(committed.storageKey), true);

  // Confirm 0 temp files were written into data/tmp
  const tmpDir = path.join(rootDir, 'tmp');
  assert.equal(fs.existsSync(tmpDir) ? fs.readdirSync(tmpDir).length : 0, 0);

  // Verify HTTP 206 byte-range decryption directly from S3 mock
  const { stream } = await driver.openBlobStream(
    {
      sha256: committed.sha256,
      storage_driver: 's3',
      storage_key: committed.storageKey,
      size_bytes: committed.sizeBytes,
      stored_bytes: committed.storedBytes,
      encoding: 'none',
      encrypted: 1,
      salt_hex: committed.saltHex,
      mirrored: 0,
    },
    { start: 5_500_000, end: 5_501_023 }
  );
  const chunks: Buffer[] = [];
  for await (const c of stream) {
    chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  }
  assert.deepEqual(Buffer.concat(chunks), payload.subarray(5_500_000, 5_501_024));
});

test('Storage limit telemetry and VAULT_QUOTA_BYTES enforcement', async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vd-quota-'));
  const config: AppConfig = {
    ...makeHardenedConfig(rootDir),
    vaultQuotaBytes: 4096,
  };
  const { app, db } = await buildApp({
    config,
    dbPath: path.join(rootDir, 'quota.db'),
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
    payload: { email: 'q@vault.test', name: 'Quota User', password: 'StrongPassword!1' },
  });
  const cookie = extractCookie(reg.headers['set-cookie']);

  const vault0 = await app.inject({
    method: 'GET',
    url: '/api/vault',
    headers: { cookie },
  });
  assert.equal(vault0.statusCode, 200);
  const s0 = vault0.json().storageStats;
  assert.equal(s0.effectiveLimitBytes, 4096);
  assert.equal(s0.remainingBytes, 4096);
  assert.equal(s0.usedPercent, 0);
  assert.ok(typeof s0.diskFreeBytes === 'number' && s0.diskFreeBytes > 0);
  assert.ok(typeof s0.diskTotalBytes === 'number' && s0.diskTotalBytes > 0);

  // Upload 1024-byte incompressible binary -> fits inside 4096 quota
  const okBuf = crypto.randomBytes(1024);
  const initOk = await app.inject({
    method: 'POST',
    url: '/api/uploads/init',
    headers: { cookie },
    payload: { filename: 'small.bin', totalBytes: okBuf.length },
  });
  assert.equal(initOk.statusCode, 201);
  await app.inject({
    method: 'POST',
    url: `/api/uploads/${initOk.json().uploadId}/chunk`,
    headers: { cookie, 'content-type': 'application/octet-stream', 'x-chunk-offset': '0' },
    payload: okBuf,
  });
  await app.inject({
    method: 'POST',
    url: `/api/uploads/${initOk.json().uploadId}/complete`,
    headers: { cookie },
    payload: {},
  });

  const vault1 = await app.inject({
    method: 'GET',
    url: '/api/vault',
    headers: { cookie },
  });
  const s1 = vault1.json().storageStats;
  assert.ok(s1.storedBytes > 1024 && s1.storedBytes < 4096);
  assert.equal(s1.remainingBytes, 4096 - s1.storedBytes);
  assert.ok(s1.usedPercent > 25 && s1.usedPercent < 50);

  // Upload 4000 bytes -> exceeds remaining quota -> 507 Insufficient Storage
  const overInit = await app.inject({
    method: 'POST',
    url: '/api/uploads/init',
    headers: { cookie },
    payload: { filename: 'toobig.bin', totalBytes: 4000 },
  });
  assert.equal(overInit.statusCode, 507);
});

test('Direct browser-to-S3 presigned multipart endpoints sign parts, verify SHA-256, deduplicate, and abort cleanly', async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vd-presigned-'));
  const s3Objects = new Map<string, Buffer>();
  const mpUploads = new Map<string, { key: string; parts: Map<number, Buffer> }>();
  const abortedIds: string[] = [];

  const originalSend = S3Client.prototype.send;
  S3Client.prototype.send = (async function (command: unknown) {
    const cmdName = (command as { constructor: { name: string } }).constructor.name;
    const input = (command as { input: Record<string, unknown> }).input;

    if (cmdName === 'CreateMultipartUploadCommand') {
      const uploadId = `mp-direct-${mpUploads.size + 1}`;
      mpUploads.set(uploadId, { key: String(input.Key), parts: new Map() });
      return { UploadId: uploadId };
    }
    if (cmdName === 'CompleteMultipartUploadCommand') {
      const mp = mpUploads.get(String(input.UploadId))!;
      const ordered = [...mp.parts.entries()].sort((a, b) => a[0] - b[0]).map((p) => p[1]);
      s3Objects.set(mp.key, Buffer.concat(ordered));
      return {};
    }
    if (cmdName === 'AbortMultipartUploadCommand') {
      abortedIds.push(String(input.UploadId));
      mpUploads.delete(String(input.UploadId));
      return {};
    }
    if (cmdName === 'HeadObjectCommand') {
      const key = String(input.Key);
      if (!s3Objects.has(key)) throw new Error('NotFound');
      return { ContentLength: s3Objects.get(key)!.length };
    }
    if (cmdName === 'CopyObjectCommand') {
      const copySource = String(input.CopySource);
      const srcKey = copySource.slice(copySource.indexOf('/') + 1);
      s3Objects.set(String(input.Key), Buffer.from(s3Objects.get(srcKey)!));
      return {};
    }
    if (cmdName === 'DeleteObjectCommand') {
      s3Objects.delete(String(input.Key));
      return {};
    }
    if (cmdName === 'GetObjectCommand') {
      const buf = s3Objects.get(String(input.Key))!;
      const { Readable } = await import('node:stream');
      return { Body: Readable.from([buf]), ContentLength: buf.length };
    }
    throw new Error(`Unexpected S3 command: ${cmdName}`);
  }) as typeof S3Client.prototype.send;

  const config: AppConfig = {
    ...makeHardenedConfig(rootDir),
    storageDriver: 's3',
    s3DirectPresigned: true,
    s3: {
      endpoint: 'https://s3.us-east-005.backblazeb2.com',
      region: 'us-east-005',
      bucket: 'direct-bucket',
      accessKeyId: 'test-access-key',
      secretAccessKey: 'test-secret-key',
      forcePathStyle: true,
    },
  };

  const { app, db } = await buildApp({
    config,
    dbPath: path.join(rootDir, 'presigned.db'),
    enableStaticClient: false,
  });

  t.after(async () => {
    S3Client.prototype.send = originalSend;
    await app.close();
    await db.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  const reg = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email: 'direct@vault.test', name: 'Direct User', password: 'StrongPassword!1' },
  });
  const cookie = extractCookie(reg.headers['set-cookie']);

  const payload = Buffer.from('Direct S3 presigned multipart file contents for VaultDrive!');
  const initRes = await app.inject({
    method: 'POST',
    url: '/api/uploads/init',
    headers: { cookie },
    payload: { filename: 'direct.txt', declaredMime: 'text/plain', totalBytes: payload.length },
  });
  assert.equal(initRes.statusCode, 201);
  assert.equal(initRes.json().directPresigned, true);
  assert.ok(initRes.json().maxChunkBytes >= 5 * 1024 * 1024);

  const uploadId = initRes.json().uploadId as string;
  const signRes = await app.inject({
    method: 'GET',
    url: `/api/uploads/${uploadId}/sign-part?partNumber=1`,
    headers: { cookie },
  });
  assert.equal(signRes.statusCode, 200);
  assert.ok((signRes.json().url as string).includes('X-Amz-Signature='));

  // Simulate browser PUT storing part 1 directly against S3 multipart state
  mpUploads.get('mp-direct-1')!.parts.set(1, payload);

  const doneRes = await app.inject({
    method: 'POST',
    url: `/api/uploads/${uploadId}/complete`,
    headers: { cookie },
    payload: { parts: [{ PartNumber: 1, ETag: '"direct-etag-1"' }] },
  });
  assert.equal(doneRes.statusCode, 201);
  assert.equal(doneRes.json().encrypted, false);
  assert.equal(s3Objects.has(`staging/${uploadId}`), false);

  const readRes = await app.inject({
    method: 'GET',
    url: `/api/files/${doneRes.json().fileId}/inline`,
    headers: { cookie },
  });
  assert.equal(readRes.statusCode, 200);
  assert.deepEqual(readRes.rawPayload, payload);

  // Also confirm cancelling an open direct upload aborts S3 multipart
  const abortInit = await app.inject({
    method: 'POST',
    url: '/api/uploads/init',
    headers: { cookie },
    payload: { filename: 'cancelled.bin', totalBytes: 128 },
  });
  const abortId = abortInit.json().uploadId as string;
  const abortDel = await app.inject({
    method: 'DELETE',
    url: `/api/uploads/${abortId}`,
    headers: { cookie },
  });
  assert.equal(abortDel.statusCode, 200);
  assert.deepEqual(abortedIds, ['mp-direct-2']);
});

test('ClamAV zINSTREAM scanner rejects infected uploads and DELETE /api/auth/sessions revokes all sessions', async (t) => {
  const { Duplex } = await import('node:stream');
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vd-clamav-'));

  const originalCreateConnection = net.createConnection;
  net.createConnection = (() => {
    const chunks: Buffer[] = [];
    let responded = false;
    const sock = new Duplex({
      read() {},
      write(chunk: Buffer, _enc, cb) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        const buf = Buffer.concat(chunks);
        const nullIdx = buf.indexOf(0);
        if (nullIdx !== -1 && !responded) {
          let pos = nullIdx + 1;
          const fileBytes: Buffer[] = [];
          while (pos + 4 <= buf.length) {
            const len = buf.readUInt32BE(pos);
            pos += 4;
            if (len === 0) {
              responded = true;
              const full = Buffer.concat(fileBytes).toString('utf8');
              const reply = full.includes('EICAR-TEST-VIRUS')
                ? 'stream: Eicar-Test-Signature FOUND\0'
                : 'stream: OK\0';
              sock.push(Buffer.from(reply, 'utf8'));
              sock.push(null);
              break;
            }
            if (pos + len > buf.length) break;
            fileBytes.push(buf.subarray(pos, pos + len));
            pos += len;
          }
        }
        cb();
      },
    }) as unknown as net.Socket;
    (sock as unknown as { setTimeout: () => net.Socket }).setTimeout = () => sock;
    queueMicrotask(() => sock.emit('connect'));
    return sock;
  }) as unknown as typeof net.createConnection;

  const config: AppConfig = {
    ...makeHardenedConfig(rootDir),
    clamav: { host: '127.0.0.1', port: 3310 },
  };
  const { app, db } = await buildApp({
    config,
    dbPath: path.join(rootDir, 'clam.db'),
    enableStaticClient: false,
  });

  t.after(async () => {
    net.createConnection = originalCreateConnection;
    await app.close();
    await db.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  const reg = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email: 'clam@vault.test', name: 'Clam User', password: 'StrongPassword!1' },
  });
  const cookie = extractCookie(reg.headers['set-cookie']);

  const uploadWithScan = async (filename: string, buf: Buffer) => {
    const init = await app.inject({
      method: 'POST',
      url: '/api/uploads/init',
      headers: { cookie },
      payload: { filename, totalBytes: buf.length },
    });
    const upId = init.json().uploadId as string;
    await app.inject({
      method: 'POST',
      url: `/api/uploads/${upId}/chunk`,
      headers: { cookie, 'content-type': 'application/octet-stream', 'x-chunk-offset': '0' },
      payload: buf,
    });
    return app.inject({
      method: 'POST',
      url: `/api/uploads/${upId}/complete`,
      headers: { cookie },
      payload: {},
    });
  };

  const cleanRes = await uploadWithScan('clean.txt', Buffer.from('completely clean text'));
  assert.equal(cleanRes.statusCode, 201);

  const infectedRes = await uploadWithScan('bad.txt', Buffer.from('payload EICAR-TEST-VIRUS here'));
  assert.equal(infectedRes.statusCode, 422);

  // DELETE /api/auth/sessions revokes current session too
  const revokeAll = await app.inject({
    method: 'DELETE',
    url: '/api/auth/sessions',
    headers: { cookie },
  });
  assert.equal(revokeAll.statusCode, 200);

  const afterRevoke = await app.inject({
    method: 'GET',
    url: '/api/vault',
    headers: { cookie },
  });
  assert.equal(afterRevoke.statusCode, 401);
});


