import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { VaultDatabase } from '../db/schema.js';
import { requireAuth } from '../auth/middleware.js';
import { canPerform, getFilePermission, logAudit } from '../auth/permissions.js';

export function registerAnnotationRoutes(app: FastifyInstance, db: VaultDatabase): void {
  app.get('/api/files/:id/annotations', { preHandler: requireAuth }, async (request, reply) => {
    const user = request.authUser!;
    const { id } = request.params as { id: string };
    const { versionId } = request.query as { versionId?: string };

    const perm = await getFilePermission(db, user.id, id);
    if (perm === 'none') {
      return reply.code(403).send({ error: 'Access denied' });
    }

    const rows = versionId
      ? await db.all(
          `SELECT a.*, u.name AS author_name, u.email AS author_email
           FROM annotations a
           JOIN users u ON u.id = a.author_id
           WHERE a.file_id = ? AND a.version_id = ?
           ORDER BY a.created_at ASC`,
          id,
          versionId
        )
      : await db.all(
          `SELECT a.*, u.name AS author_name, u.email AS author_email
           FROM annotations a
           JOIN users u ON u.id = a.author_id
           WHERE a.file_id = ?
           ORDER BY a.created_at ASC`,
          id
        );

    return { annotations: rows };
  });

  app.post('/api/files/:id/annotations', { preHandler: requireAuth }, async (request, reply) => {
    const user = request.authUser!;
    const { id } = request.params as { id: string };
    const perm = await getFilePermission(db, user.id, id);
    if (!canPerform(perm, 'annotate')) {
      return reply.code(403).send({ error: 'Annotate permission is required' });
    }

    const body = (request.body ?? {}) as {
      versionId?: string;
      kind?: 'comment' | 'pdf_overlay' | 'image_overlay' | 'timestamp_note';
      anchorLabel?: string;
      body?: string;
      payloadJson?: unknown;
    };

    const file = await db.get<{ id: string; current_version_id: string }>(
      'SELECT id, current_version_id FROM files WHERE id = ?',
      id
    );

    if (!file) {
      return reply.code(404).send({ error: 'File not found' });
    }

    const targetVersionId = body.versionId || file.current_version_id;
    const validVersion = await db.get(
      'SELECT id FROM file_versions WHERE id = ? AND file_id = ?',
      targetVersionId,
      id
    );
    if (!validVersion) {
      return reply.code(400).send({ error: 'Invalid versionId' });
    }

    const kind =
      body.kind === 'pdf_overlay' ||
      body.kind === 'image_overlay' ||
      body.kind === 'timestamp_note'
        ? body.kind
        : 'comment';

    const serializedPayload = JSON.stringify(body.payloadJson ?? {});
    if (serializedPayload.length > 2 * 1024 * 1024) {
      return reply.code(413).send({ error: 'Annotation payload too large' });
    }

    const annotationId = crypto.randomUUID();
    const now = Date.now();

    await db.run(
      `INSERT INTO annotations (
        id, file_id, version_id, author_id, kind, anchor_label, body, payload_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      annotationId,
      id,
      targetVersionId,
      user.id,
      kind,
      (body.anchorLabel || '').slice(0, 120),
      (body.body || '').slice(0, 5000),
      serializedPayload,
      now,
      now
    );

    await logAudit(db, user.id, 'annotation.create', 'file', id, {
      annotationId,
      kind,
      anchorLabel: body.anchorLabel || '',
    });

    const created = await db.get(
      `SELECT a.*, u.name AS author_name, u.email AS author_email
       FROM annotations a
       JOIN users u ON u.id = a.author_id
       WHERE a.id = ?`,
      annotationId
    );

    return reply.code(201).send({ annotation: created });
  });

  app.delete('/api/annotations/:annotationId', { preHandler: requireAuth }, async (request, reply) => {
    const user = request.authUser!;
    const { annotationId } = request.params as { annotationId: string };

    const annotation = await db.get<{ id: string; file_id: string; author_id: string }>(
      'SELECT id, file_id, author_id FROM annotations WHERE id = ?',
      annotationId
    );

    if (!annotation) {
      return reply.code(404).send({ error: 'Annotation not found' });
    }

    const perm = await getFilePermission(db, user.id, annotation.file_id);
    if (annotation.author_id !== user.id && perm !== 'owner') {
      return reply.code(403).send({ error: 'Only the author or file owner can remove this annotation' });
    }

    await db.run('DELETE FROM annotations WHERE id = ?', annotationId);
    await logAudit(db, user.id, 'annotation.delete', 'file', annotation.file_id, { annotationId });
    return { ok: true };
  });
}
