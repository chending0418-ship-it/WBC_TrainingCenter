import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { ApiError } from './booking.ts';
import { transaction } from './database.ts';
import { object, requiredText } from './input.ts';
import { venueDate } from './time.ts';
import { verifyNoticeSnapshot } from './training-notice.ts';

function invalid(): never {
  throw new ApiError(400, 'INVALID_NOTICE', '通知内容或图片有误，请检查后重试。');
}

// Scope both image keys so older tabs cannot replace a newly wrapped layer.
// Drafts and confirmed text revisions are independent of the image layout.
function layoutPrefix(query: unknown) {
  const { layout } = object(query);
  if (layout === undefined) return '';
  if (layout === '2') return 'v2:';
  invalid();
}

function cleanItems(value: unknown) {
  if (!Array.isArray(value) || !value.length || value.length > 8) invalid();
  function text(input: unknown, limit: number) {
    const t = requiredText(input, limit);
    if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(t)) invalid();
    return t;
  }
  return JSON.stringify(value.map(raw => {
    const { title, details } = object(raw);
    if (!Array.isArray(details) || details.length > 3) invalid();
    return { title: text(title, 18), details: details.map(s => text(s, 60)) };
  }));
}

// The same photographic header is shared by every image. Store the variable layer
// losslessly, without duplicating that photo in SQLite or sending it on each save.
async function imageLayer(input: unknown) {
  if (typeof input !== 'string' || !input.startsWith('iVBORw0KGgo')) invalid();
  try {
    const image = sharp(Buffer.from(input, 'base64'), { limitInputPixels: 2160 * 7400 });
    const meta = await image.metadata();
    if (meta.format !== 'png' || meta.width !== 2160 || meta.height < 1400 || meta.height > 7400) invalid();
    return await image.webp({ lossless: true, effort: 1 }).toBuffer();
  } catch { invalid(); }
}

export function registerNoticeImages(app: FastifyInstance, db: DatabaseSync, clock: () => Date,
  authorizeWeb: (header?: string) => unknown) {
  const edit = db.prepare('SELECT revision, items FROM training_notice_edits WHERE class_id=? AND fingerprint=?');
  const save = db.prepare(`INSERT INTO training_notice_edits (class_id,fingerprint,items,revision) VALUES (?,?,?,?)
    ON CONFLICT(class_id,fingerprint) DO UPDATE SET items=excluded.items, revision=excluded.revision`);
  const put = db.prepare(`INSERT INTO training_notice_images (courses,revisions,layer,saved_at) VALUES (?,?,?,?)
    ON CONFLICT(courses) DO UPDATE SET revisions=excluded.revisions, layer=excluded.layer, saved_at=excluded.saved_at`);
  const read = db.prepare('SELECT layer FROM training_notice_images WHERE revisions=?');
  const exists = db.prepare('SELECT 1 FROM training_notice_images WHERE revisions=?');
  function check(header?: string) {
    if (!authorizeWeb(header)) throw new ApiError(401, 'NOT_AUTHORIZED', '请先登录管理后台');
  }
  app.get('/api/admin/training-notices/layers/:revision', async (request, reply) => {
    check(request.headers.authorization);
    const revision = requiredText(object(request.params).revision);
    if (revision.includes(':')) invalid();
    const result = read.get(layoutPrefix(request.query) + revision);
    if (!result) return reply.header('Cache-Control', 'no-store').code(204).send();
    return reply.header('Cache-Control', 'private, no-store').type('image/webp').send(Buffer.from(result.layer as Uint8Array));
  });

  app.post('/api/admin/training-notices/save', { bodyLimit: 6 * 1024 * 1024 }, async (request, reply) => {
    check(request.headers.authorization);
    reply.header('Cache-Control', 'no-store');
    const prefix = layoutPrefix(request.query);
    const { lessons, layer } = object(request.body);
    if (!Array.isArray(lessons) || !lessons.length || lessons.length > 2) invalid();
    function current() {
      check(request.headers.authorization);
      return (lessons as unknown[]).map(input => {
        const row = object(input);
        const id = requiredText(row.id);
        const { fingerprint, snapshot } = verifyNoticeSnapshot(db, id, row);
        const items = cleanItems(row.items);
        const previous = edit.get(id, fingerprint);
        if ((previous?.revision ?? '') !== row.revision && previous?.items !== items) {
          throw new ApiError(409, 'NOTICE_STALE', '通知已由其他管理员更新，请刷新课表。');
        }
        return { id, fingerprint, items, snapshot, revision: previous?.items === items ? String(previous.revision) : '' };
      });
    }
    const [a,b] = current();
    if (b && (a.snapshot.endsAt > b.snapshot.startsAt || venueDate(a.snapshot.startsAt) !== venueDate(b.snapshot.startsAt)
        || a.snapshot.venue !== b.snapshot.venue || a.snapshot.coachName !== b.snapshot.coachName)) invalid();
    const previous = b ? [a.revision, b.revision] : [a.revision];
    if (previous.every(Boolean) && exists.get(prefix + previous.join('.'))) return { revisions: previous };
    const image = layer == null ? undefined : await imageLayer(layer);
    return transaction(db, () => {
      const rows = current();
      const revisions = rows.map(row => {
        if (row.revision) return row.revision;
        if (!image) invalid();
        const revision = randomUUID();
        save.run(row.id, row.fingerprint, row.items, revision);
        return revision;
      });
      const key = prefix + revisions.join('.');
      if (!exists.get(key)) {
        if (!image) throw new ApiError(409, 'NOTICE_STALE', '通知已变更，请刷新课表后保存。');
        put.run(prefix + JSON.stringify(rows.map(r => r.id)), key, image, clock().toISOString());
      }
      return { revisions };
    });
  });
}
