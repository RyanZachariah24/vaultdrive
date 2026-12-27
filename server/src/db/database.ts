import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import pg from 'pg';

// Parse PostgreSQL int8/BIGINT (OID 20) as JavaScript number cleanly
pg.types.setTypeParser(20, (val: string) => Number(val));

export interface DbQueryRunner {
  readonly driver: 'sqlite' | 'postgres';
  get<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T | undefined>;
  all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T[]>;
  run(sql: string, ...params: unknown[]): Promise<void>;
}

export interface VaultDatabase extends DbQueryRunner {
  transaction<T>(fn: (tx: DbQueryRunner) => Promise<T>): Promise<T>;
  execRaw(sql: string): Promise<void>;
  backupTo(tmpDir: string): Promise<{
    bytes: Buffer;
    contentType: string;
    filenameExt: string;
  }>;
  close(): Promise<void>;
}

/**
 * Converts `?` positional placeholders to PostgreSQL `$1, $2, ...` while ignoring `?`
 * inside single-quoted string literals.
 */
export function toPgPlaceholders(sql: string): string {
  let out = '';
  let index = 1;
  let inSingleQuote = false;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'") {
      out += ch;
      if (inSingleQuote && sql[i + 1] === "'") {
        out += "'";
        i += 1;
      } else {
        inSingleQuote = !inSingleQuote;
      }
    } else if (ch === '?' && !inSingleQuote) {
      out += `$${index}`;
      index += 1;
    } else {
      out += ch;
    }
  }

  return out;
}

type SqlInputValue = string | number | bigint | Uint8Array | null;

function normalizeParams(params: unknown[]): SqlInputValue[] {
  return params.map((p) => (p === undefined ? null : (p as SqlInputValue)));
}

export class SqliteVaultDatabase implements VaultDatabase {
  readonly driver = 'sqlite' as const;
  private readonly raw: DatabaseSync;
  private txChain: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(dbPath: string) {
    this.raw = new DatabaseSync(dbPath);
    this.raw.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
    `);
  }

  async get<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T | undefined> {
    return this.raw.prepare(sql).get(...normalizeParams(params)) as T | undefined;
  }

  async all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T[]> {
    return this.raw.prepare(sql).all(...normalizeParams(params)) as T[];
  }

  async run(sql: string, ...params: unknown[]): Promise<void> {
    this.raw.prepare(sql).run(...normalizeParams(params));
  }

  async execRaw(sql: string): Promise<void> {
    this.raw.exec(sql);
  }

  async transaction<T>(fn: (tx: DbQueryRunner) => Promise<T>): Promise<T> {
    const runTx = async (): Promise<T> => {
      this.raw.exec('BEGIN IMMEDIATE');
      try {
        const res = await fn(this);
        this.raw.exec('COMMIT');
        return res;
      } catch (err) {
        try {
          this.raw.exec('ROLLBACK');
        } catch {
          // ignore rollback error if not in tx
        }
        throw err;
      }
    };

    const next = this.txChain.then(runTx, runTx);
    this.txChain = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  async backupTo(tmpDir: string) {
    fs.mkdirSync(tmpDir, { recursive: true });
    const snapshotPath = path.join(tmpDir, `backup-${crypto.randomUUID()}.db`);
    const escaped = snapshotPath.replace(/'/g, "''");
    this.raw.exec(`VACUUM INTO '${escaped}'`);
    const bytes = await fsPromises.readFile(snapshotPath);
    await fsPromises.unlink(snapshotPath).catch(() => undefined);
    return {
      bytes,
      contentType: 'application/x-sqlite3',
      filenameExt: 'db',
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.raw.close();
  }
}

export class PostgresVaultDatabase implements VaultDatabase {
  readonly driver = 'postgres' as const;
  private readonly pool: pg.Pool;
  private closed = false;

  constructor(poolOrUrl: string | pg.Pool) {
    this.pool =
      typeof poolOrUrl === 'string'
        ? new pg.Pool({
            connectionString: poolOrUrl,
            max: 10,
            ssl:
              poolOrUrl.includes('localhost') || poolOrUrl.includes('127.0.0.1')
                ? undefined
                : { rejectUnauthorized: false },
          })
        : poolOrUrl;
  }

  async get<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T | undefined> {
    const res = await this.pool.query(toPgPlaceholders(sql), normalizeParams(params));
    return res.rows[0] as T | undefined;
  }

  async all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T[]> {
    const res = await this.pool.query(toPgPlaceholders(sql), normalizeParams(params));
    return res.rows as T[];
  }

  async run(sql: string, ...params: unknown[]): Promise<void> {
    await this.pool.query(toPgPlaceholders(sql), normalizeParams(params));
  }

  async execRaw(sql: string): Promise<void> {
    await this.pool.query(sql);
  }

  async transaction<T>(fn: (tx: DbQueryRunner) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    const runner: DbQueryRunner = {
      driver: 'postgres',
      get: async <R = Record<string, unknown>>(sql: string, ...params: unknown[]) => {
        const res = await client.query(toPgPlaceholders(sql), normalizeParams(params));
        return res.rows[0] as R | undefined;
      },
      all: async <R = Record<string, unknown>>(sql: string, ...params: unknown[]) => {
        const res = await client.query(toPgPlaceholders(sql), normalizeParams(params));
        return res.rows as R[];
      },
      run: async (sql: string, ...params: unknown[]) => {
        await client.query(toPgPlaceholders(sql), normalizeParams(params));
      },
    };

    try {
      await client.query('BEGIN');
      const result = await fn(runner);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async backupTo() {
    const tables = [
      'users',
      'invites',
      'folders',
      'blobs',
      'files',
      'file_versions',
      'annotations',
      'shares',
      'audit_logs',
    ];
    const snapshot: Record<string, unknown[]> = {};
    await this.transaction(async (tx) => {
      for (const t of tables) {
        snapshot[t] = await tx.all(`SELECT * FROM ${t}`);
      }
    });
    return {
      bytes: Buffer.from(JSON.stringify({ exportedAt: new Date().toISOString(), snapshot }, null, 2)),
      contentType: 'application/json; charset=utf-8',
      filenameExt: 'json',
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.pool.end();
  }
}
