import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const FRAME_PLAINTEXT_SIZE = 64 * 1024; // 64 KiB
export const FRAME_TAG_BYTES = 16;
export const FRAME_CIPHER_STRIDE = FRAME_PLAINTEXT_SIZE + FRAME_TAG_BYTES;
export const HEADER_SIZE = 40; // 'VDF1' (4) + salt (16) + baseNonce (12) + plainLen (8)
const HEADER_MAGIC = Buffer.from('VDF1', 'ascii');

const COMPRESSIBLE_EXTENSIONS = new Set([
  '.txt',
  '.log',
  '.md',
  '.markdown',
  '.json',
  '.csv',
  '.tsv',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.py',
  '.css',
  '.html',
  '.htm',
  '.xml',
  '.svg',
  '.yaml',
  '.yml',
  '.sql',
  '.pdf',
  '.docx',
  '.xlsx',
]);

export function shouldAttemptZstdCompression(
  filename: string,
  effectiveMime: string,
  sizeBytes: number
): boolean {
  if (sizeBytes < 256 || sizeBytes > 256 * 1024 * 1024) {
    return false;
  }
  const ext = path.extname(filename).toLowerCase();
  if (COMPRESSIBLE_EXTENSIONS.has(ext)) {
    return true;
  }
  return (
    effectiveMime.startsWith('text/') ||
    effectiveMime === 'application/json' ||
    effectiveMime === 'application/pdf' ||
    effectiveMime === 'application/xml'
  );
}

export async function tryZstdCompressFile(
  srcPath: string,
  destPath: string,
  originalSize: number
): Promise<{ compressed: boolean; outputPath: string; outputSize: number }> {
  await pipeline(
    fs.createReadStream(srcPath),
    zlib.createZstdCompress({
      params: { [zlib.constants.ZSTD_c_compressionLevel]: 3 },
    }),
    fs.createWriteStream(destPath)
  );
  const stat = await fsPromises.stat(destPath);
  if (stat.size < Math.floor(originalSize * 0.95)) {
    return { compressed: true, outputPath: destPath, outputSize: stat.size };
  }
  await fsPromises.unlink(destPath).catch(() => undefined);
  return { compressed: false, outputPath: srcPath, outputSize: originalSize };
}

export function deriveBlobStorageHash(masterKey: Buffer, plaintextSha256: string): string {
  return crypto.createHmac('sha256', masterKey).update(plaintextSha256).digest('hex');
}

export function deriveBlobKey(masterKey: Buffer, salt: Buffer): Buffer {
  return Buffer.from(
    crypto.hkdfSync('sha256', masterKey, salt, Buffer.from('vaultdrive-blob-v1'), 32)
  );
}

function makeFrameNonce(baseNonce: Buffer, frameIndex: bigint): Buffer {
  const nonce = Buffer.from(baseNonce);
  const idxBuf = Buffer.alloc(8);
  idxBuf.writeBigUInt64BE(frameIndex, 0);
  for (let i = 0; i < 8; i++) {
    nonce[4 + i] ^= idxBuf[i];
  }
  return nonce;
}

function makeFrameAad(salt: Buffer, frameIndex: bigint): Buffer {
  const aad = Buffer.alloc(24);
  salt.copy(aad, 0);
  aad.writeBigUInt64BE(frameIndex, 16);
  return aad;
}

export function buildSealedHeader(salt: Buffer, baseNonce: Buffer, plainLength: number): Buffer {
  const header = Buffer.alloc(HEADER_SIZE);
  HEADER_MAGIC.copy(header, 0);
  salt.copy(header, 4);
  baseNonce.copy(header, 20);
  header.writeBigUInt64BE(BigInt(plainLength), 32);
  return header;
}

export function parseSealedHeader(header: Buffer): {
  salt: Buffer;
  baseNonce: Buffer;
  plainLength: number;
} {
  if (header.length < HEADER_SIZE || !header.subarray(0, 4).equals(HEADER_MAGIC)) {
    throw new Error('Corrupted encrypted blob header');
  }
  return {
    salt: Buffer.from(header.subarray(4, 20)),
    baseNonce: Buffer.from(header.subarray(20, 32)),
    plainLength: Number(header.readBigUInt64BE(32)),
  };
}

export function sealFrame(
  blobKey: Buffer,
  salt: Buffer,
  baseNonce: Buffer,
  frameIndex: bigint,
  plaintextFrame: Buffer
): Buffer {
  const nonce = makeFrameNonce(baseNonce, frameIndex);
  const aad = makeFrameAad(salt, frameIndex);
  const cipher = crypto.createCipheriv('aes-256-gcm', blobKey, nonce);
  cipher.setAAD(aad);
  const encrypted = Buffer.concat([cipher.update(plaintextFrame), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([encrypted, tag]);
}

export function openFrame(
  blobKey: Buffer,
  salt: Buffer,
  baseNonce: Buffer,
  frameIndex: bigint,
  cipherFrameWithTag: Buffer
): Buffer {
  if (cipherFrameWithTag.length < FRAME_TAG_BYTES) {
    throw new Error(`Truncated encrypted frame #${frameIndex}`);
  }
  const split = cipherFrameWithTag.length - FRAME_TAG_BYTES;
  const ciphertext = cipherFrameWithTag.subarray(0, split);
  const tag = cipherFrameWithTag.subarray(split);
  const nonce = makeFrameNonce(baseNonce, frameIndex);
  const aad = makeFrameAad(salt, frameIndex);
  const decipher = crypto.createDecipheriv('aes-256-gcm', blobKey, nonce);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export class StreamingFrameSealer {
  readonly salt: Buffer;
  readonly baseNonce: Buffer;
  private readonly blobKey: Buffer;
  private readonly expectedPlainLength: number;
  private headerEmitted = false;
  private frameIndex = 0n;
  private buffer: Buffer = Buffer.alloc(0);

  constructor(masterKey: Buffer, expectedPlainLength: number) {
    this.salt = crypto.randomBytes(16);
    this.baseNonce = crypto.randomBytes(12);
    this.blobKey = deriveBlobKey(masterKey, this.salt);
    this.expectedPlainLength = expectedPlainLength;
  }

  push(chunk: Buffer): Buffer {
    const out: Buffer[] = [];
    if (!this.headerEmitted) {
      out.push(buildSealedHeader(this.salt, this.baseNonce, this.expectedPlainLength));
      this.headerEmitted = true;
    }

    if (chunk.length > 0) {
      this.buffer = this.buffer.length > 0 ? Buffer.concat([this.buffer, chunk]) : chunk;
    }

    while (this.buffer.length >= FRAME_PLAINTEXT_SIZE) {
      const frame = this.buffer.subarray(0, FRAME_PLAINTEXT_SIZE);
      this.buffer = this.buffer.subarray(FRAME_PLAINTEXT_SIZE);
      out.push(sealFrame(this.blobKey, this.salt, this.baseNonce, this.frameIndex, frame));
      this.frameIndex += 1n;
    }

    return out.length > 0 ? Buffer.concat(out) : Buffer.alloc(0);
  }

  finish(): Buffer {
    const out: Buffer[] = [];
    if (!this.headerEmitted) {
      out.push(buildSealedHeader(this.salt, this.baseNonce, this.expectedPlainLength));
      this.headerEmitted = true;
    }
    if (this.buffer.length > 0) {
      out.push(sealFrame(this.blobKey, this.salt, this.baseNonce, this.frameIndex, this.buffer));
      this.frameIndex += 1n;
      this.buffer = Buffer.alloc(0);
    }
    return out.length > 0 ? Buffer.concat(out) : Buffer.alloc(0);
  }
}

export async function encryptFileToSealedFrames(
  srcPath: string,
  destPath: string,
  masterKey: Buffer,
  plainLength: number
): Promise<{ storedBytes: number; saltHex: string }> {
  const sealer = new StreamingFrameSealer(masterKey, plainLength);
  let storedBytes = 0;

  await new Promise<void>((resolve, reject) => {
    const rs = fs.createReadStream(srcPath, { highWaterMark: FRAME_PLAINTEXT_SIZE });
    const ws = fs.createWriteStream(destPath);

    ws.on('error', reject);
    rs.on('error', reject);

    rs.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      const sealed = sealer.push(buf);
      if (sealed.length > 0) {
        storedBytes += sealed.length;
        if (!ws.write(sealed)) {
          rs.pause();
          ws.once('drain', () => rs.resume());
        }
      }
    });

    rs.on('end', () => {
      const tail = sealer.finish();
      if (tail.length > 0) {
        storedBytes += tail.length;
        ws.write(tail);
      }
      ws.end(() => resolve());
    });
  });

  return { storedBytes, saltHex: sealer.salt.toString('hex') };
}

export function computeSealedPlainRange(
  plainLength: number,
  range?: { start: number; end: number }
): {
  startPlain: number;
  endPlain: number;
  firstFrame: number;
  lastFrame: number;
  cipherStart: number;
  cipherEnd: number;
} {
  if (plainLength === 0) {
    return {
      startPlain: 0,
      endPlain: -1,
      firstFrame: 0,
      lastFrame: -1,
      cipherStart: 0,
      cipherEnd: HEADER_SIZE - 1,
    };
  }
  const startPlain = range ? range.start : 0;
  const endPlain = range ? range.end : plainLength - 1;
  const firstFrame = Math.floor(startPlain / FRAME_PLAINTEXT_SIZE);
  const lastFrame = Math.floor(endPlain / FRAME_PLAINTEXT_SIZE);
  const cipherStart = HEADER_SIZE + firstFrame * FRAME_CIPHER_STRIDE;
  const lastFramePlainLen = Math.min(
    FRAME_PLAINTEXT_SIZE,
    plainLength - lastFrame * FRAME_PLAINTEXT_SIZE
  );
  const cipherEnd =
    HEADER_SIZE + lastFrame * FRAME_CIPHER_STRIDE + lastFramePlainLen + FRAME_TAG_BYTES - 1;

  return {
    startPlain,
    endPlain,
    firstFrame,
    lastFrame,
    cipherStart,
    cipherEnd,
  };
}

async function readExactStreamBytes(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

export async function createDecryptedRangeStream(
  openCipherRange: (range: { start: number; end: number }) => Promise<Readable>,
  masterKey: Buffer,
  expectedPlainLength: number,
  plainRange?: { start: number; end: number }
): Promise<Readable> {
  async function* generatePlaintext(): AsyncGenerator<Buffer> {
    const headerStream = await openCipherRange({ start: 0, end: HEADER_SIZE - 1 });
    const headerBuf = await readExactStreamBytes(headerStream);
    const { salt, baseNonce, plainLength } = parseSealedHeader(headerBuf);

    if (plainLength !== expectedPlainLength) {
      throw new Error('Encrypted blob length metadata mismatch');
    }
    if (plainLength === 0) {
      return;
    }

    const blobKey = deriveBlobKey(masterKey, salt);
    const plan = computeSealedPlainRange(plainLength, plainRange);
    const cipherStream = await openCipherRange({
      start: plan.cipherStart,
      end: plan.cipherEnd,
    });

    let frameIdx = BigInt(plan.firstFrame);
    let pending: Buffer = Buffer.alloc(0);

    const expectedCipherSizeForFrame = (idx: bigint): number => {
      const offset = Number(idx) * FRAME_PLAINTEXT_SIZE;
      const framePlain = Math.min(FRAME_PLAINTEXT_SIZE, plainLength - offset);
      return framePlain + FRAME_TAG_BYTES;
    };

    const emitDecryptedFrame = (idx: bigint, plainFrame: Buffer): Buffer | null => {
      const frameStartPlain = Number(idx) * FRAME_PLAINTEXT_SIZE;
      const sliceStart = Math.max(0, plan.startPlain - frameStartPlain);
      const sliceEnd = Math.min(plainFrame.length, plan.endPlain - frameStartPlain + 1);
      if (sliceEnd <= sliceStart) return null;
      return plainFrame.subarray(sliceStart, sliceEnd);
    };

    for await (const chunk of cipherStream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      pending = pending.length > 0 ? Buffer.concat([pending, buf]) : buf;

      while (Number(frameIdx) <= plan.lastFrame) {
        const needed = expectedCipherSizeForFrame(frameIdx);
        if (pending.length < needed) break;
        const cipherFrame = pending.subarray(0, needed);
        pending = pending.subarray(needed);
        const plainFrame = openFrame(blobKey, salt, baseNonce, frameIdx, cipherFrame);
        const out = emitDecryptedFrame(frameIdx, plainFrame);
        if (out) yield out;
        frameIdx += 1n;
      }
    }

    if (Number(frameIdx) <= plan.lastFrame || pending.length > 0) {
      throw new Error('Encrypted blob truncated or corrupted');
    }
  }

  const gen = generatePlaintext();
  const first = await gen.next();
  if (first.done) {
    return Readable.from([]);
  }
  async function* primed() {
    yield first.value;
    yield* gen;
  }
  return Readable.from(primed());
}

export function createPlainRangeSliceTransform(range: { start: number; end: number }): Transform {
  let offset = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      const chunkStart = offset;
      const chunkEnd = offset + chunk.length - 1;
      offset += chunk.length;

      if (chunkEnd < range.start || chunkStart > range.end) {
        callback();
        return;
      }
      const sliceStart = Math.max(0, range.start - chunkStart);
      const sliceEnd = Math.min(chunk.length, range.end - chunkStart + 1);
      callback(null, chunk.subarray(sliceStart, sliceEnd));
    },
  });
}

export function encryptSmallSecret(masterKey: Buffer, plaintext: string): string {
  const salt = crypto.randomBytes(16);
  const nonce = crypto.randomBytes(12);
  const key = Buffer.from(
    crypto.hkdfSync('sha256', masterKey, salt, Buffer.from('vaultdrive-secret-v1'), 32)
  );
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${salt.toString('hex')}:${nonce.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`;
}

export function decryptSmallSecret(masterKey: Buffer, encoded: string): string {
  const parts = encoded.split(':');
  if (parts.length !== 4) {
    throw new Error('Invalid encrypted secret format');
  }
  const [saltHex, nonceHex, tagHex, encHex] = parts;
  const key = Buffer.from(
    crypto.hkdfSync(
      'sha256',
      masterKey,
      Buffer.from(saltHex, 'hex'),
      Buffer.from('vaultdrive-secret-v1'),
      32
    )
  );
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(nonceHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  return Buffer.concat([decipher.update(Buffer.from(encHex, 'hex')), decipher.final()]).toString(
    'utf8'
  );
}
