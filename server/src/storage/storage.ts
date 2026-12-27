import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  S3Client,
  PutObjectCommand,
  CopyObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { fileTypeFromBuffer } from 'file-type';
import type { AppConfig, S3Settings } from '../config.js';
import { encodeContentDispositionFilename, resolveSafeMime } from '../utils/security.js';
import {
  createDecryptedRangeStream,
  createPlainRangeSliceTransform,
  deriveBlobStorageHash,
  encryptFileToSealedFrames,
  FRAME_PLAINTEXT_SIZE,
  shouldAttemptZstdCompression,
  StreamingFrameSealer,
  tryZstdCompressFile,
} from './cryptoStorage.js';

export interface BlobRecordMeta {
  sha256: string;
  storage_driver: 'local' | 's3';
  storage_key: string;
  size_bytes: number;
  stored_bytes: number;
  encoding: 'none' | 'zstd';
  encrypted: number;
  salt_hex: string;
  mirrored: number;
}

export interface CommittedBlob {
  sha256: string;
  sizeBytes: number;
  storedBytes: number;
  storageKey: string;
  encoding: 'none' | 'zstd';
  encrypted: boolean;
  saltHex: string;
  mirrored: boolean;
  detectedMime?: string;
}

export interface StreamingUploadHandle {
  uploadId: string;
  pushChunk(chunk: Buffer): Promise<void>;
  complete(filename: string, declaredMime: string): Promise<CommittedBlob>;
  abort(): Promise<void>;
}

export interface StorageDriver {
  readonly driverName: 'local' | 's3';
  readonly hasMirror: boolean;
  commitTempFile(
    tempPath: string,
    filename: string,
    declaredMime: string
  ): Promise<CommittedBlob>;
  openBlobStream(
    blob: BlobRecordMeta,
    range?: { start: number; end: number }
  ): Promise<{ stream: Readable; contentLength: number }>;
  deleteBlob(storageKey: string): Promise<void>;
  verifyBlobIntegrity(blob: BlobRecordMeta): Promise<{
    status: 'healthy' | 'corrupted' | 'missing' | 'repaired_from_mirror';
    detail?: string;
  }>;
  supportsZeroDiskStreaming(): boolean;
  startZeroDiskUpload?(
    uploadId: string,
    totalBytes: number
  ): Promise<StreamingUploadHandle>;
  supportsDirectPresigned(): boolean;
  initDirectMultipart?(key: string, contentType: string): Promise<{ uploadId: string; key: string }>;
  signDirectUploadPart?(key: string, uploadId: string, partNumber: number): Promise<string>;
  completeDirectMultipart?(
    key: string,
    uploadId: string,
    parts: Array<{ PartNumber: number; ETag: string }>
  ): Promise<void>;
  finalizeDirectMultipart?(
    stagingKey: string,
    uploadId: string,
    parts: Array<{ PartNumber: number; ETag: string }>,
    expectedSizeBytes: number
  ): Promise<CommittedBlob>;
  abortDirectMultipart?(key: string, uploadId: string): Promise<void>;
  getSignedInlineUrl?(storageKey: string, mimeType: string, filename: string): Promise<string | null>;
}

export interface RawBackend {
  readonly driverName: 'local' | 's3';
  exists(storageKey: string): Promise<boolean>;
  putFile(storageKey: string, localFilePath: string, sizeBytes: number): Promise<void>;
  openRawRange(storageKey: string, range?: { start: number; end: number }): Promise<Readable>;
  getRawSize(storageKey: string): Promise<number>;
  deleteRaw(storageKey: string): Promise<void>;
}

async function inspectFileHashAndMagic(filePath: string): Promise<{
  sha256: string;
  sizeBytes: number;
  detectedMime?: string;
}> {
  const hash = crypto.createHash('sha256');
  let sizeBytes = 0;
  const headChunks: Buffer[] = [];
  let headCollected = 0;

  await new Promise<void>((resolve, reject) => {
    const rs = fs.createReadStream(filePath);
    rs.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      hash.update(buf);
      sizeBytes += buf.length;
      if (headCollected < 8192) {
        const needed = Math.min(buf.length, 8192 - headCollected);
        headChunks.push(buf.subarray(0, needed));
        headCollected += needed;
      }
    });
    rs.on('error', reject);
    rs.on('end', resolve);
  });

  const headBuffer = Buffer.concat(headChunks);
  const detected = headBuffer.length > 0 ? await fileTypeFromBuffer(headBuffer) : undefined;
  return {
    sha256: hash.digest('hex'),
    sizeBytes,
    detectedMime: detected?.mime,
  };
}

function makeStorageKey(
  sha256: string,
  encryptionEnabled: boolean,
  masterKey: Buffer,
  isS3: boolean
): string {
  const keyHash = encryptionEnabled ? deriveBlobStorageHash(masterKey, sha256) : sha256;
  const rel = `${keyHash.slice(0, 2)}/${keyHash.slice(2, 4)}/${keyHash}`;
  return isS3 ? `blobs/${rel}` : rel;
}

class LocalRawBackend implements RawBackend {
  readonly driverName = 'local' as const;
  private readonly blobsDir: string;

  constructor(baseDir: string) {
    this.blobsDir = path.join(baseDir, 'blobs');
    fs.mkdirSync(this.blobsDir, { recursive: true });
  }

  private resolveKeyPath(storageKey: string): string {
    const cleanKey = storageKey.startsWith('blobs/') ? storageKey.slice('blobs/'.length) : storageKey;
    const fullPath = path.resolve(this.blobsDir, cleanKey);
    const base = path.resolve(this.blobsDir) + path.sep;
    if (!fullPath.startsWith(base)) {
      throw new Error('Invalid local storage key');
    }
    return fullPath;
  }

  async exists(storageKey: string): Promise<boolean> {
    return fs.existsSync(this.resolveKeyPath(storageKey));
  }

  async putFile(storageKey: string, localFilePath: string): Promise<void> {
    const targetPath = this.resolveKeyPath(storageKey);
    await fsPromises.mkdir(path.dirname(targetPath), { recursive: true });
    if (fs.existsSync(targetPath)) return;
    await fsPromises.copyFile(localFilePath, targetPath);
  }

  async openRawRange(storageKey: string, range?: { start: number; end: number }): Promise<Readable> {
    const targetPath = this.resolveKeyPath(storageKey);
    return range
      ? fs.createReadStream(targetPath, { start: range.start, end: range.end })
      : fs.createReadStream(targetPath);
  }

  async getRawSize(storageKey: string): Promise<number> {
    const stat = await fsPromises.stat(this.resolveKeyPath(storageKey));
    return stat.size;
  }

  async deleteRaw(storageKey: string): Promise<void> {
    await fsPromises.unlink(this.resolveKeyPath(storageKey)).catch(() => undefined);
  }
}

class S3RawBackend implements RawBackend {
  readonly driverName = 's3' as const;
  readonly client: S3Client;
  readonly bucket: string;

  constructor(s3Config: S3Settings) {
    if (!s3Config.bucket || !s3Config.accessKeyId || !s3Config.secretAccessKey) {
      throw new Error('S3 storage driver selected, but S3_BUCKET / credentials are missing');
    }
    this.bucket = s3Config.bucket;
    this.client = new S3Client({
      region: s3Config.region,
      endpoint: s3Config.endpoint,
      forcePathStyle: s3Config.forcePathStyle,
      credentials: {
        accessKeyId: s3Config.accessKeyId,
        secretAccessKey: s3Config.secretAccessKey,
      },
    });
  }

  private normalizeKey(storageKey: string): string {
    if (storageKey.startsWith('blobs/') || storageKey.startsWith('staging/')) {
      return storageKey;
    }
    return `blobs/${storageKey}`;
  }

  async exists(storageKey: string): Promise<boolean> {
    try {
      await this.client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: this.normalizeKey(storageKey) })
      );
      return true;
    } catch {
      return false;
    }
  }

  async putFile(storageKey: string, localFilePath: string, sizeBytes: number): Promise<void> {
    const key = this.normalizeKey(storageKey);
    if (await this.exists(key)) return;

    const partSize = 8 * 1024 * 1024;
    if (sizeBytes <= partSize * 2) {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: fs.createReadStream(localFilePath),
          ContentLength: sizeBytes,
        })
      );
      return;
    }

    const created = await this.client.send(
      new CreateMultipartUploadCommand({ Bucket: this.bucket, Key: key })
    );
    const uploadId = created.UploadId!;
    const parts: Array<{ PartNumber: number; ETag: string }> = [];
    let partNumber = 1;
    let offset = 0;

    try {
      while (offset < sizeBytes) {
        const end = Math.min(offset + partSize - 1, sizeBytes - 1);
        const len = end - offset + 1;
        const uploaded = await this.client.send(
          new UploadPartCommand({
            Bucket: this.bucket,
            Key: key,
            UploadId: uploadId,
            PartNumber: partNumber,
            Body: fs.createReadStream(localFilePath, { start: offset, end }),
            ContentLength: len,
          })
        );
        parts.push({ PartNumber: partNumber, ETag: uploaded.ETag! });
        partNumber += 1;
        offset = end + 1;
      }

      await this.client.send(
        new CompleteMultipartUploadCommand({
          Bucket: this.bucket,
          Key: key,
          UploadId: uploadId,
          MultipartUpload: { Parts: parts },
        })
      );
    } catch (err) {
      await this.client
        .send(new AbortMultipartUploadCommand({ Bucket: this.bucket, Key: key, UploadId: uploadId }))
        .catch(() => undefined);
      throw err;
    }
  }

  async openRawRange(storageKey: string, range?: { start: number; end: number }): Promise<Readable> {
    const res = await this.client.send(
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: this.normalizeKey(storageKey),
        Range: range ? `bytes=${range.start}-${range.end}` : undefined,
      })
    );
    if (!res.Body) throw new Error('Empty S3 stream');
    return res.Body as Readable;
  }

  async getRawSize(storageKey: string): Promise<number> {
    const res = await this.client.send(
      new HeadObjectCommand({ Bucket: this.bucket, Key: this.normalizeKey(storageKey) })
    );
    return res.ContentLength ?? 0;
  }

  async deleteRaw(storageKey: string): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({ Bucket: this.bucket, Key: this.normalizeKey(storageKey) })
    );
  }
}

async function openPlainStreamFromBackend(
  backend: RawBackend,
  blob: BlobRecordMeta,
  masterKey: Buffer,
  range?: { start: number; end: number }
): Promise<{ stream: Readable; contentLength: number }> {
  const isCompressed = blob.encoding === 'zstd';
  const isEncrypted = blob.encrypted === 1;

  if (!isEncrypted && !isCompressed) {
    const stream = await backend.openRawRange(blob.storage_key, range);
    const contentLength = range ? range.end - range.start + 1 : blob.size_bytes;
    return { stream, contentLength };
  }

  if (isEncrypted && !isCompressed) {
    const plainLen = blob.stored_bytes > 0 && blob.size_bytes === 0 ? 0 : blob.size_bytes;
    const stream = await createDecryptedRangeStream(
      (cipherRange) => backend.openRawRange(blob.storage_key, cipherRange),
      masterKey,
      plainLen,
      range
    );
    const contentLength = range ? range.end - range.start + 1 : blob.size_bytes;
    return { stream, contentLength };
  }

  // Zstandard compressed blob (with or without AES-256-GCM encryption)
  let compressedStream: Readable;
  if (isEncrypted) {
    const headerStream = await backend.openRawRange(blob.storage_key, { start: 0, end: 39 });
    const headerChunks: Buffer[] = [];
    for await (const c of headerStream) {
      headerChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    }
    const headerBuf = Buffer.concat(headerChunks);
    const compressedPlainLen = Number(headerBuf.readBigUInt64BE(32));
    compressedStream = await createDecryptedRangeStream(
      (cipherRange) => backend.openRawRange(blob.storage_key, cipherRange),
      masterKey,
      compressedPlainLen
    );
  } else {
    compressedStream = await backend.openRawRange(blob.storage_key);
  }

  const zstdOut = zlib.createZstdDecompress();
  compressedStream.on('error', (err) => zstdOut.destroy(err));
  const decompressed = compressedStream.pipe(zstdOut);

  if (range) {
    const slicer = createPlainRangeSliceTransform(range);
    decompressed.on('error', (err) => slicer.destroy(err));
    const sliced = decompressed.pipe(slicer);
    return { stream: sliced, contentLength: range.end - range.start + 1 };
  }
  return { stream: decompressed, contentLength: blob.size_bytes };
}

async function verifyBackendBlobHash(
  backend: RawBackend,
  blob: BlobRecordMeta,
  masterKey: Buffer
): Promise<boolean> {
  if (!(await backend.exists(blob.storage_key))) {
    return false;
  }
  const { stream } = await openPlainStreamFromBackend(backend, blob, masterKey);
  const hash = crypto.createHash('sha256');
  for await (const chunk of stream) {
    hash.update(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return hash.digest('hex') === blob.sha256;
}

export class UnifiedStorageDriver implements StorageDriver {
  readonly driverName: 'local' | 's3';
  readonly hasMirror: boolean;
  private readonly primary: RawBackend;
  private readonly mirror: RawBackend | null;
  private readonly s3Primary: S3RawBackend | null;
  private readonly config: AppConfig;

  constructor(config: AppConfig) {
    this.config = config;
    this.driverName = config.storageDriver;

    if (config.storageDriver === 's3') {
      this.s3Primary = new S3RawBackend(config.s3);
      this.primary = this.s3Primary;
    } else {
      this.s3Primary = null;
      this.primary = new LocalRawBackend(config.dataDir);
    }

    if (config.mirror.s3) {
      this.mirror = new S3RawBackend(config.mirror.s3);
    } else if (config.mirror.localDir) {
      this.mirror = new LocalRawBackend(config.mirror.localDir);
    } else {
      this.mirror = null;
    }
    this.hasMirror = Boolean(this.mirror);
  }

  supportsDirectPresigned(): boolean {
    return Boolean(this.s3Primary) && this.config.s3DirectPresigned;
  }

  supportsZeroDiskStreaming(): boolean {
    return Boolean(this.s3Primary);
  }

  async commitTempFile(
    tempPath: string,
    filename: string,
    declaredMime: string
  ): Promise<CommittedBlob> {
    const { sha256, sizeBytes, detectedMime } = await inspectFileHashAndMagic(tempPath);
    const { effectiveMime } = resolveSafeMime(filename, detectedMime, declaredMime);
    const storageKey = makeStorageKey(
      sha256,
      this.config.encryptionEnabled,
      this.config.masterKey,
      this.driverName === 's3'
    );

    const primaryExists = await this.primary.exists(storageKey);
    const mirrorExists = this.mirror ? await this.mirror.exists(storageKey) : true;

    if (primaryExists && mirrorExists) {
      await fsPromises.unlink(tempPath).catch(() => undefined);
      const storedBytes = await this.primary.getRawSize(storageKey).catch(() => sizeBytes);
      return {
        sha256,
        sizeBytes,
        storedBytes,
        storageKey,
        encoding: 'none',
        encrypted: this.config.encryptionEnabled,
        saltHex: '',
        mirrored: Boolean(this.mirror),
        detectedMime,
      };
    }

    // Step 1: Optional Zstandard compression on compressible files
    let payloadPath = tempPath;
    let payloadSize = sizeBytes;
    let encoding: 'none' | 'zstd' = 'none';
    const zstdTmpPath = `${tempPath}.zst`;

    if (
      this.config.compressionEnabled &&
      shouldAttemptZstdCompression(filename, effectiveMime, sizeBytes)
    ) {
      const compRes = await tryZstdCompressFile(tempPath, zstdTmpPath, sizeBytes);
      if (compRes.compressed) {
        encoding = 'zstd';
        payloadPath = compRes.outputPath;
        payloadSize = compRes.outputSize;
      }
    }

    // Step 2: Optional 64 KiB framed AES-256-GCM encryption
    let finalArtifactPath = payloadPath;
    let storedBytes = payloadSize;
    let saltHex = '';
    const encTmpPath = `${tempPath}.enc`;

    if (this.config.encryptionEnabled) {
      const sealed = await encryptFileToSealedFrames(
        payloadPath,
        encTmpPath,
        this.config.masterKey,
        payloadSize
      );
      finalArtifactPath = encTmpPath;
      storedBytes = sealed.storedBytes;
      saltHex = sealed.saltHex;
    }

    try {
      if (!primaryExists) {
        await this.primary.putFile(storageKey, finalArtifactPath, storedBytes);
      }
      let mirrored = false;
      if (this.mirror) {
        await this.mirror.putFile(storageKey, finalArtifactPath, storedBytes);
        mirrored = true;
      }

      return {
        sha256,
        sizeBytes,
        storedBytes,
        storageKey,
        encoding,
        encrypted: this.config.encryptionEnabled,
        saltHex,
        mirrored,
        detectedMime,
      };
    } finally {
      await fsPromises.unlink(tempPath).catch(() => undefined);
      await fsPromises.unlink(zstdTmpPath).catch(() => undefined);
      await fsPromises.unlink(encTmpPath).catch(() => undefined);
    }
  }

  async startZeroDiskUpload(uploadId: string, totalBytes: number): Promise<StreamingUploadHandle> {
    if (!this.s3Primary) {
      throw new Error('Zero-disk S3 streaming requires STORAGE_DRIVER=s3');
    }

    const s3 = this.s3Primary;
    const stagingKey = `staging/${uploadId}`;
    const created = await s3.client.send(
      new CreateMultipartUploadCommand({ Bucket: s3.bucket, Key: stagingKey })
    );
    const s3UploadId = created.UploadId!;

    // 80 * 64 KiB = 5,242,880 plaintext bytes -> >= 5 MiB S3 part size requirement
    const PART_PLAINTEXT_TARGET = 80 * FRAME_PLAINTEXT_SIZE;
    const sealer = this.config.encryptionEnabled
      ? new StreamingFrameSealer(this.config.masterKey, totalBytes)
      : null;

    const shaHash = crypto.createHash('sha256');
    const headChunks: Buffer[] = [];
    let headLen = 0;
    let plainReceived = 0;
    let storedBytes = 0;
    let buffered: Buffer = Buffer.alloc(0);
    let partNumber = 1;
    const completedParts: Array<{ PartNumber: number; ETag: string }> = [];

    const flushPart = async (plainSlice: Buffer, isFinal: boolean) => {
      const payload = sealer
        ? isFinal
          ? Buffer.concat([sealer.push(plainSlice), sealer.finish()])
          : sealer.push(plainSlice)
        : plainSlice;

      if (payload.length === 0 && !isFinal) return;
      if (payload.length === 0 && isFinal && completedParts.length > 0) return;

      const uploaded = await s3.client.send(
        new UploadPartCommand({
          Bucket: s3.bucket,
          Key: stagingKey,
          UploadId: s3UploadId,
          PartNumber: partNumber,
          Body: payload,
          ContentLength: payload.length,
        })
      );
      storedBytes += payload.length;
      completedParts.push({ PartNumber: partNumber, ETag: uploaded.ETag! });
      partNumber += 1;
    };

    return {
      uploadId,
      async pushChunk(chunk: Buffer) {
        shaHash.update(chunk);
        plainReceived += chunk.length;
        if (headLen < 8192) {
          const take = Math.min(chunk.length, 8192 - headLen);
          headChunks.push(chunk.subarray(0, take));
          headLen += take;
        }

        buffered = buffered.length > 0 ? Buffer.concat([buffered, chunk]) : chunk;
        while (buffered.length >= PART_PLAINTEXT_TARGET) {
          const slice = buffered.subarray(0, PART_PLAINTEXT_TARGET);
          buffered = buffered.subarray(PART_PLAINTEXT_TARGET);
          await flushPart(slice, false);
        }
      },

      complete: async (_filename: string, _declaredMime: string): Promise<CommittedBlob> => {
        await flushPart(buffered, true);
        buffered = Buffer.alloc(0);

        await s3.client.send(
          new CompleteMultipartUploadCommand({
            Bucket: s3.bucket,
            Key: stagingKey,
            UploadId: s3UploadId,
            MultipartUpload: { Parts: completedParts },
          })
        );

        const sha256 = shaHash.digest('hex');
        const headBuf = Buffer.concat(headChunks);
        const detected = headBuf.length > 0 ? await fileTypeFromBuffer(headBuf) : undefined;
        const storageKey = makeStorageKey(
          sha256,
          this.config.encryptionEnabled,
          this.config.masterKey,
          true
        );

        const exists = await s3.exists(storageKey);
        if (!exists) {
          await s3.client.send(
            new CopyObjectCommand({
              Bucket: s3.bucket,
              CopySource: `${s3.bucket}/${stagingKey}`,
              Key: storageKey,
            })
          );
        }
        await s3.deleteRaw(stagingKey).catch(() => undefined);

        const mirrored = await this.replicateS3ToMirror(uploadId, storageKey, storedBytes);

        return {
          sha256,
          sizeBytes: plainReceived,
          storedBytes,
          storageKey,
          encoding: 'none',
          encrypted: this.config.encryptionEnabled,
          saltHex: sealer ? sealer.salt.toString('hex') : '',
          mirrored,
          detectedMime: detected?.mime,
        };
      },

      async abort() {
        await s3.client
          .send(
            new AbortMultipartUploadCommand({
              Bucket: s3.bucket,
              Key: stagingKey,
              UploadId: s3UploadId,
            })
          )
          .catch(() => undefined);
      },
    };
  }

  async openBlobStream(
    blob: BlobRecordMeta,
    range?: { start: number; end: number }
  ): Promise<{ stream: Readable; contentLength: number }> {
    try {
      return await openPlainStreamFromBackend(this.primary, blob, this.config.masterKey, range);
    } catch (primaryErr) {
      if (!this.mirror) {
        throw primaryErr;
      }
      // Automatic failover to secondary mirror when primary is unavailable/corrupted
      return openPlainStreamFromBackend(this.mirror, blob, this.config.masterKey, range);
    }
  }

  async deleteBlob(storageKey: string): Promise<void> {
    await this.primary.deleteRaw(storageKey);
    if (this.mirror) {
      await this.mirror.deleteRaw(storageKey).catch(() => undefined);
    }
  }

  async verifyBlobIntegrity(blob: BlobRecordMeta): Promise<{
    status: 'healthy' | 'corrupted' | 'missing' | 'repaired_from_mirror';
    detail?: string;
  }> {
    const primaryExists = await this.primary.exists(blob.storage_key);
    let primaryOk = false;

    if (primaryExists) {
      try {
        primaryOk = await verifyBackendBlobHash(this.primary, blob, this.config.masterKey);
      } catch {
        primaryOk = false;
      }
    }

    if (primaryOk) {
      return { status: 'healthy' };
    }

    if (this.mirror && (await this.mirror.exists(blob.storage_key))) {
      try {
        const mirrorOk = await verifyBackendBlobHash(this.mirror, blob, this.config.masterKey);
        if (mirrorOk) {
          // Self-heal primary from verified mirror
          const tmpHeal = path.join(this.config.dataDir, 'tmp', `heal-${crypto.randomUUID()}`);
          await fsPromises.mkdir(path.dirname(tmpHeal), { recursive: true });
          const rawStream = await this.mirror.openRawRange(blob.storage_key);
          await pipeline(rawStream, fs.createWriteStream(tmpHeal));
          const stat = await fsPromises.stat(tmpHeal);
          await this.primary.deleteRaw(blob.storage_key).catch(() => undefined);
          await this.primary.putFile(blob.storage_key, tmpHeal, stat.size);
          await fsPromises.unlink(tmpHeal).catch(() => undefined);
          return {
            status: 'repaired_from_mirror',
            detail: primaryExists
              ? 'Primary blob failed integrity check and was repaired from mirror'
              : 'Missing primary blob restored from mirror',
          };
        }
      } catch {
        // fall through
      }
    }

    return {
      status: primaryExists ? 'corrupted' : 'missing',
      detail: primaryExists ? 'Checksum / AES-GCM auth tag verification failed' : 'Blob missing on storage',
    };
  }

  async initDirectMultipart(key: string, contentType: string): Promise<{ uploadId: string; key: string }> {
    if (!this.s3Primary) throw new Error('S3 driver not enabled');
    const created = await this.s3Primary.client.send(
      new CreateMultipartUploadCommand({
        Bucket: this.s3Primary.bucket,
        Key: key,
        ContentType: contentType,
      })
    );
    return { uploadId: created.UploadId!, key };
  }

  async signDirectUploadPart(key: string, uploadId: string, partNumber: number): Promise<string> {
    if (!this.s3Primary) throw new Error('S3 driver not enabled');
    const cmd = new UploadPartCommand({
      Bucket: this.s3Primary.bucket,
      Key: key,
      UploadId: uploadId,
      PartNumber: partNumber,
    });
    return getSignedUrl(this.s3Primary.client, cmd, { expiresIn: 900 });
  }

  private async replicateS3ToMirror(
    opId: string,
    storageKey: string,
    storedBytes: number
  ): Promise<boolean> {
    if (!this.mirror || !this.s3Primary) return false;
    if (!(await this.mirror.exists(storageKey))) {
      const tmpMirror = path.join(this.config.dataDir, 'tmp', `mirror-${opId}`);
      await fsPromises.mkdir(path.dirname(tmpMirror), { recursive: true });
      const rawStream = await this.s3Primary.openRawRange(storageKey);
      await pipeline(rawStream, fs.createWriteStream(tmpMirror));
      await this.mirror.putFile(storageKey, tmpMirror, storedBytes);
      await fsPromises.unlink(tmpMirror).catch(() => undefined);
    }
    return true;
  }

  async completeDirectMultipart(
    key: string,
    uploadId: string,
    parts: Array<{ PartNumber: number; ETag: string }>
  ): Promise<void> {
    if (!this.s3Primary) throw new Error('S3 driver not enabled');
    const sorted = [...parts].sort((a, b) => a.PartNumber - b.PartNumber);
    await this.s3Primary.client.send(
      new CompleteMultipartUploadCommand({
        Bucket: this.s3Primary.bucket,
        Key: key,
        UploadId: uploadId,
        MultipartUpload: { Parts: sorted },
      })
    );
  }

  async finalizeDirectMultipart(
    stagingKey: string,
    uploadId: string,
    parts: Array<{ PartNumber: number; ETag: string }>,
    expectedSizeBytes: number
  ): Promise<CommittedBlob> {
    if (!this.s3Primary) throw new Error('S3 driver not enabled');
    const s3 = this.s3Primary;
    await this.completeDirectMultipart(stagingKey, uploadId, parts);

    const shaHash = crypto.createHash('sha256');
    let actualBytes = 0;
    const headChunks: Buffer[] = [];
    let headLen = 0;

    try {
      const rawStream = await s3.openRawRange(stagingKey);
      for await (const chunk of rawStream) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        shaHash.update(buf);
        actualBytes += buf.length;
        if (headLen < 8192) {
          const take = Math.min(buf.length, 8192 - headLen);
          headChunks.push(buf.subarray(0, take));
          headLen += take;
        }
      }

      if (actualBytes !== expectedSizeBytes) {
        throw new Error(`Uploaded size mismatch (expected ${expectedSizeBytes}, got ${actualBytes})`);
      }

      const sha256 = shaHash.digest('hex');
      const headBuf = Buffer.concat(headChunks);
      const detected = headBuf.length > 0 ? await fileTypeFromBuffer(headBuf) : undefined;
      const storageKey = makeStorageKey(sha256, false, this.config.masterKey, true);

      if (!(await s3.exists(storageKey))) {
        await s3.client.send(
          new CopyObjectCommand({
            Bucket: s3.bucket,
            CopySource: `${s3.bucket}/${stagingKey}`,
            Key: storageKey,
          })
        );
      }

      const mirrored = await this.replicateS3ToMirror(crypto.randomUUID(), storageKey, actualBytes);

      return {
        sha256,
        sizeBytes: actualBytes,
        storedBytes: actualBytes,
        storageKey,
        encoding: 'none',
        encrypted: false,
        saltHex: '',
        mirrored,
        detectedMime: detected?.mime,
      };
    } finally {
      await s3.deleteRaw(stagingKey).catch(() => undefined);
    }
  }

  async abortDirectMultipart(key: string, uploadId: string): Promise<void> {
    if (!this.s3Primary) throw new Error('S3 driver not enabled');
    await this.s3Primary.client.send(
      new AbortMultipartUploadCommand({
        Bucket: this.s3Primary.bucket,
        Key: key,
        UploadId: uploadId,
      })
    );
  }

  async getSignedInlineUrl(storageKey: string, mimeType: string, filename: string): Promise<string | null> {
    if (!this.s3Primary) return null;
    const cmd = new GetObjectCommand({
      Bucket: this.s3Primary.bucket,
      Key: storageKey,
      ResponseContentDisposition: encodeContentDispositionFilename(filename),
      ResponseContentType: mimeType,
    });
    return getSignedUrl(this.s3Primary.client, cmd, { expiresIn: 300 });
  }
}

export function createStorageDriver(config: AppConfig): StorageDriver {
  return new UnifiedStorageDriver(config);
}
