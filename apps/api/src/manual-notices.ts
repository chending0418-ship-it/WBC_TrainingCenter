import type { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance } from 'fastify';
import { ApiError } from './booking.ts';
import { audit, transaction } from './database.ts';
import { dateInput, integer, object } from './input.ts';
import { coachConflict, trainingInstant } from './internal-training.ts';
import { manualPeriods } from './training-notice.ts';

function invalid(message = '请检查训练通知的内容。'): never {
  throw new ApiError(400, 'VALIDATION_ERROR', message);
}

function noticeId(params: unknown) {
  const { id } = object(params);
  if (typeof id !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-)4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)) {
    invalid('通知编号无效。');
  }
  return id;
}

function line(value: unknown, limit: number, label: string) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > limit || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)) {
    invalid('请填写' + label + '，最多 ' + limit + ' 字。');
  }
  return value.trim();
}

function items(value: unknown) {
  if (!Array.isArray(value) || !value.length || value.length > 8) invalid('每个时段请填写 1 至 8 个训练项目。');
  return value.map(item => {
    const { title, details } = object(item);
    if (!Array.isArray(details)) invalid();
    const lines = details.filter(detail => typeof detail !== 'string' || detail.trim());
    if (lines.length > 3) invalid('每个项目的说明最多 3 行。');
    return { title: line(title, 18, '训练项目名称'), details: lines.map(detail => line(detail, 60, '训练说明')) };
  });
}

// The source records the last organized input, which may intentionally differ
// from the current plan and times after the administrator edits the notice.
function sourceInput(source: unknown) {
  if (source === '') return '';
  if (typeof source !== 'string' || source.length > 12000) invalid();
  let parsed: unknown;
  try { parsed = JSON.parse(source); } catch { invalid(); }
  const { trainingPlan, periods } = object(parsed);
  if (typeof trainingPlan !== 'string' || !trainingPlan.trim() || trainingPlan.length > 5000) invalid();
  return JSON.stringify({ trainingPlan, periods: manualPeriods(periods) });
}

function draftInput(value: unknown) {
  const draft = object(value);
  const date = dateInput(draft.date);
  if (date < '1900-01-01') invalid('请选择有效的训练日期。');
  const { trainingPlan, warning, edited, single, periods, coaches } = draft;
  if (typeof trainingPlan !== 'string' || trainingPlan.length > 5000) invalid('教练原稿最多 5000 字。');
  if (typeof edited !== 'boolean' || typeof single !== 'boolean' || !Array.isArray(periods)) invalid();
  if (!Array.isArray(coaches) || !coaches.length) invalid('请至少选择一位教练员。');
  const roster = coaches.map(item => {
    const { id, name } = object(item);
    return { id: line(id, 100, '教练编号'), name: line(name, 40, '教练姓名') };
  });
  if (new Set(roster.map(coach => coach.id)).size !== roster.length) invalid('教练员不能重复选择。');
  return {
    title: line(draft.title, 50, '通知标题'), date, venue: line(draft.venue, 50, '训练场地'), coaches: roster, trainingPlan,
    periods: manualPeriods(periods).map((time, i) => ({ ...time, items: items(periods[i].items) })),
    source: sourceInput(draft.source), warning: warning === '' ? '' : line(warning, 200, '核对提醒'), edited, single
  };
}

export type ManualNoticeDraft = ReturnType<typeof draftInput>;
type Row = { seq: number; id: string; revision: number; updatedAt: string; draft: string; scheduled: number };

function detail({ id, revision, updatedAt, draft, scheduled }: Row) {
  return { id, revision, updatedAt, scheduled: !!scheduled, draft: JSON.parse(draft) as ManualNoticeDraft };
}

function missing(): never {
  throw new ApiError(404, 'MANUAL_NOTICE_NOT_FOUND', '未找到这份训练通知。');
}

function changed(): never {
  throw new ApiError(409, 'MANUAL_NOTICE_CHANGED', '这份训练通知已更新，请重新打开后再编辑。');
}

function checkAgenda(db: DatabaseSync, id: string, draft: ManualNoticeDraft) {
  for (const { start, end } of draft.periods) {
    const from = trainingInstant(draft.date, start);
    const to = trainingInstant(draft.date, end);
    for (const coach of draft.coaches) {
      if (coachConflict(db, coach.id, from, to, { noticeId: id })) {
        throw new ApiError(409, 'SCHEDULE_CONFLICT',
          `${coach.name} 在 ${draft.date} ${start}–${end} 已有安排。请调整时段或教练，或取消勾选「加入工作日程」。`);
      }
    }
  }
}

const fields = 'seq,notice_id AS id,revision,updated_at AS updatedAt,draft,scheduled';
const latestSql = `SELECT ${fields} FROM manual_training_notices WHERE notice_id=? ORDER BY revision DESC LIMIT 1`;
const insertSql = 'INSERT INTO manual_training_notices(notice_id,revision,draft,updated_at,scheduled) VALUES (?,?,?,?,?)';

// Both administrator clients can remove an assignment without obtaining the Web-only draft.
export function cancelInternalTraining(db: DatabaseSync, params: unknown, body: unknown, actor: string, now: string) {
  const id = noticeId(params);
  const revision = integer(object(body).revision, 1, Number.MAX_SAFE_INTEGER - 1);
  return transaction(db, () => {
    const latest = db.prepare(latestSql).get(id) as Row | undefined;
    if (!latest) missing();
    if (!latest.scheduled && latest.revision === revision + 1) {
      // A repeated cancellation must not turn an unrelated edit into a successful retry.
      const prior = db.prepare('SELECT scheduled,draft FROM manual_training_notices WHERE notice_id=? AND revision=?').get(id, revision);
      if (prior?.scheduled === 1 && prior.draft === latest.draft) return { noticeId: id, revision: latest.revision, scheduled: false };
    }
    if (latest.revision !== revision) changed();
    if (!latest.scheduled) return { noticeId: id, revision, scheduled: false };
    db.prepare(insertSql).run(id, revision + 1, latest.draft, now, 0);
    audit(db, actor, 'INTERNAL_TRAINING_CANCELLED', id, now);
    return { noticeId: id, revision: revision + 1, scheduled: false };
  });
}

export function registerManualNotices(app: FastifyInstance, db: DatabaseSync, clock: () => Date,
  authorizeWeb: (header?: string) => { subject: string } | undefined) {
  const path = '/api/admin/manual-notices';
  const latest = db.prepare(latestSql);
  const page = db.prepare(`SELECT ${fields} FROM manual_training_notices n WHERE seq < ? AND NOT EXISTS (
    SELECT 1 FROM manual_training_notices newer WHERE newer.notice_id=n.notice_id AND newer.revision>n.revision
  ) ORDER BY seq DESC LIMIT 11`);
  const insert = db.prepare(insertSql);
  const enabled = db.prepare('SELECT id,name FROM coaches WHERE enabled=1 AND id IN (SELECT value FROM json_each(?))');

  function authorize(header?: string) {
    const actor = authorizeWeb(header);
    if (!actor) throw new ApiError(401, 'NOT_AUTHORIZED', '请先登录管理后台');
    return actor.subject;
  }

  app.get(path, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    authorize(request.headers.authorization);
    const { cursor } = object(request.query);
    if (cursor !== undefined && (typeof cursor !== 'string' || !/^[1-9]\d*$/.test(cursor) || !Number.isSafeInteger(Number(cursor)))) {
      throw new ApiError(400, 'INVALID_CURSOR', '请重新加载训练通知。');
    }
    const rows = page.all(cursor === undefined ? Number.MAX_SAFE_INTEGER : Number(cursor)) as unknown as Row[];
    const nextCursor = rows.length > 10 ? String(rows[9].seq) : null;
    const items = rows.slice(0, 10).map(row => {
      const { draft: { title, date, venue, coaches, periods }, ...meta } = detail(row);
      return { ...meta, title, date, venue, coaches, periods: periods.map(({ start, end }) => ({ start, end })) };
    });
    return { items, nextCursor };
  });

  app.get(path + '/:id', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    authorize(request.headers.authorization);
    return detail(latest.get(noticeId(request.params)) as Row | undefined ?? missing());
  });

  app.put(path + '/:id', { bodyLimit: 128 * 1024 }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const actor = authorize(request.headers.authorization);
    const id = noticeId(request.params);
    const body = object(request.body);
    const revision = integer(body.revision, 0, Number.MAX_SAFE_INTEGER - 1);
    if (body.scheduled !== undefined && typeof body.scheduled !== 'boolean') invalid('请选择是否加入工作日程。');
    const requested = body.scheduled;
    const draft = draftInput(body.draft);
    const payload = JSON.stringify(draft);
    return transaction(db, () => {
      const previous = latest.get(id) as Row | undefined;
      if (!previous && revision) missing();
      // An older PC client has no schedule control. Never publish an old draft
      // by accident or drop an assignment when that client omits the flag.
      const scheduled = requested ?? !!previous?.scheduled;
      if (previous && revision <= previous.revision && previous.draft === payload && !!previous.scheduled === scheduled) {
        return detail(previous);
      }
      if (previous && revision !== previous.revision) changed();
      // A previously confirmed name remains part of the historical notice.
      // New selections must still match the enabled system roster exactly.
      const retained = new Map(previous && detail(previous).draft.coaches.map(c => [c.id, c.name]));
      const added = scheduled ? draft.coaches : draft.coaches.filter(c => retained.get(c.id) !== c.name);
      if (added.length) {
        const current = new Map(enabled.all(JSON.stringify(added.map(c => c.id))).map(c => [c.id, c.name]));
        if (added.some(c => current.get(c.id) !== c.name)) invalid('教练员信息已变更或停用，请重新选择。');
      }
      if (scheduled) checkAgenda(db, id, draft);
      const updatedAt = clock().toISOString();
      insert.run(id, revision + 1, payload, updatedAt, Number(scheduled));
      audit(db, actor, previous ? 'MANUAL_NOTICE_UPDATED' : 'MANUAL_NOTICE_CREATED', id, updatedAt);
      return { id, revision: revision + 1, updatedAt, draft, scheduled };
    });
  });
}
