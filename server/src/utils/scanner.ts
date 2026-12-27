import fs from 'node:fs';
import net from 'node:net';

export interface ScanResult {
  clean: boolean;
  threat?: string;
  skipped?: boolean;
}

export async function scanFileWithClamAv(
  filePath: string,
  host: string | undefined,
  port: number
): Promise<ScanResult> {
  if (!host) {
    return { clean: true, skipped: true };
  }

  return new Promise<ScanResult>((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    let response = '';
    let settled = false;

    const fail = (err: Error) => {
      if (!settled) {
        settled = true;
        socket.destroy();
        reject(err);
      }
    };

    socket.setTimeout(30_000, () => fail(new Error('ClamAV scan timed out')));
    socket.on('error', (err) => fail(new Error(`ClamAV unavailable: ${err.message}`)));

    socket.on('data', (chunk) => {
      response += chunk.toString('utf8');
    });

    socket.on('end', () => {
      if (settled) return;
      settled = true;
      const trimmed = response.replace(/\0/g, '').trim();
      if (trimmed === 'stream: OK') {
        resolve({ clean: true });
      } else if (trimmed.endsWith('FOUND')) {
        resolve({ clean: false, threat: trimmed });
      } else {
        reject(new Error(`Unexpected ClamAV response: ${trimmed}`));
      }
    });

    socket.on('connect', () => {
      socket.write('zINSTREAM\0');
      const rs = fs.createReadStream(filePath, { highWaterMark: 64 * 1024 });

      rs.on('data', (chunk: Buffer | string) => {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        const lenBuf = Buffer.alloc(4);
        lenBuf.writeUInt32BE(buf.length, 0);
        const ok1 = socket.write(lenBuf);
        const ok2 = socket.write(buf);
        if (!ok1 || !ok2) {
          rs.pause();
          socket.once('drain', () => rs.resume());
        }
      });

      rs.on('error', (err) => fail(err));
      rs.on('end', () => {
        const eof = Buffer.alloc(4);
        eof.writeUInt32BE(0, 0);
        socket.write(eof);
      });
    });
  });
}
