import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import { loadConfig, type AppConfig } from './config.js';
import { openDatabase, type VaultDatabase } from './db/schema.js';
import { attachAuthContext, verifySameOriginCsrf } from './auth/middleware.js';
import { createStorageDriver, type StorageDriver } from './storage/storage.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerUploadRoutes, sweepExpiredUploads } from './routes/uploads.js';
import { registerFileRoutes } from './routes/files.js';
import { registerAnnotationRoutes } from './routes/annotations.js';
import { registerAdminRoutes } from './routes/admin.js';

export interface BuildAppOptions {
  config?: AppConfig;
  dbPath?: string;
  db?: VaultDatabase;
  storage?: StorageDriver;
  enableStaticClient?: boolean;
}

export async function buildApp(options: BuildAppOptions = {}): Promise<{
  app: FastifyInstance;
  db: VaultDatabase;
  config: AppConfig;
  storage: StorageDriver;
}> {
  const config = options.config ?? loadConfig();
  const dbPath = options.dbPath ?? path.join(config.dataDir, 'vaultdrive.db');
  const db =
    options.db ??
    (await openDatabase({
      databaseUrl: config.databaseUrl,
      sqlitePath: dbPath,
    }));
  const storage = options.storage ?? createStorageDriver(config);

  const app = Fastify({
    logger: config.isProd,
    trustProxy: true,
    bodyLimit: 4 * 1024 * 1024,
  });

  await app.register(cookie);
  await app.register(helmet, {
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
  });
  await app.register(rateLimit, {
    global: false,
  });

  app.addHook('onRequest', async (request, reply) => {
    await attachAuthContext(db, config, request);
    if (request.url.startsWith('/api/') && !verifySameOriginCsrf(request)) {
      return reply.code(403).send({ error: 'Cross-origin request blocked by CSRF guard' });
    }
  });

  registerAuthRoutes(app, db, config);
  registerUploadRoutes(app, db, config, storage);
  registerFileRoutes(app, db, storage, config);
  registerAnnotationRoutes(app, db);
  registerAdminRoutes(app, db, config, storage);

  const tmpDir = path.join(config.dataDir, 'tmp');
  await sweepExpiredUploads(db, tmpDir, storage).catch(() => undefined);
  const sweepTimer = setInterval(() => {
    sweepExpiredUploads(db, tmpDir, storage).catch(() => undefined);
  }, 60 * 60 * 1000);
  sweepTimer.unref();

  app.addHook('onClose', async () => {
    clearInterval(sweepTimer);
    await db.close().catch(() => undefined);
  });

  app.get('/api/health', async () => ({ ok: true, db: db.driver, storage: storage.driverName }));

  if (options.enableStaticClient !== false) {
    const clientDist = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '..',
      '..',
      'client',
      'dist'
    );
    if (fs.existsSync(clientDist)) {
      await app.register(fastifyStatic, {
        root: clientDist,
        prefix: '/',
      });
      app.setNotFoundHandler((request, reply) => {
        if (request.url.startsWith('/api/')) {
          return reply.code(404).send({ error: 'Not found' });
        }
        return reply.sendFile('index.html');
      });
    }
  }

  return { app, db, config, storage };
}

const isMainModule =
  import.meta.url === `file://${process.argv[1]}` ||
  process.argv[1]?.endsWith('index.ts') ||
  process.argv[1]?.endsWith('index.js');

if (isMainModule) {
  const { app, db, config } = await buildApp();
  await app.listen({ port: config.port, host: config.host });
  console.log(
    `VaultDrive server running at http://${config.host}:${config.port} (db=${db.driver}, storage=${config.storageDriver}, encrypted=${config.encryptionEnabled}, zstd=${config.compressionEnabled})`
  );
}
