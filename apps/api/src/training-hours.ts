import type { DatabaseSync } from 'node:sqlite';
import type { ClassKind, HourSource, HoursSummary } from '../../../packages/shared/contracts.js';
import { asSystem } from './operation-log.ts';
import { ApiError } from './booking.ts';
import { audit, transaction } from './database.ts';
import { integer, requiredText } from './input.ts';
import { requireWritablePlayer } from './parent-contact.ts';
import { venueDate } from './time.ts';

export const trainingYear = (instant: string | Date) => Number(venueDate(instant).slice(0, 4));
export function passExists(player: string, year: string) {
  return `EXISTS (SELECT 1 FROM annual_passes ap WHERE ap.player_id=${player} AND ap.year=${year})`;
}
export function classKind(value: unknown): ClassKind {
  if (value !== 'LARGE' && value !== 'SMALL')
    throw new ApiError(400, 'CLASS_KIND_REQUIRED', '请选择大团队训练或精品小团课');
  return value;
}

export function migrateHours(db: DatabaseSync) {
  transaction(db, () => {
    if (Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 23) return;
    // A null class_kind or hour_source identifies an archived 1.2 record.
    db.exec(`
      ALTER TABLE class_sessions ADD COLUMN class_kind TEXT CHECK(class_kind IN ('LARGE','SMALL'));
      ALTER TABLE class_templates ADD COLUMN class_kind TEXT CHECK(class_kind IN ('LARGE','SMALL'));
      ALTER TABLE bookings ADD COLUMN hour_source TEXT CHECK(hour_source IN ('PASS','LARGE','SMALL'));
      ALTER TABLE bookings ADD COLUMN hour_year INTEGER;
      ALTER TABLE bookings ADD COLUMN hour_settled INTEGER NOT NULL DEFAULT 0;
      UPDATE class_sessions SET status='CLOSED', deleted_at=coalesce(deleted_at,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
      UPDATE class_templates SET enabled=0;
      UPDATE bookings SET status='CANCELLED',cancelled_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
        WHERE status='CONFIRMED' AND (approval_pending=1 OR ends_at>strftime('%Y-%m-%dT%H:%M:%fZ','now'));
      CREATE TABLE annual_passes(player_id TEXT NOT NULL REFERENCES players(id),year INTEGER NOT NULL,
        PRIMARY KEY(player_id,year)) STRICT;
      CREATE TABLE hour_entries(id INTEGER PRIMARY KEY,player_id TEXT NOT NULL REFERENCES players(id),
        source TEXT NOT NULL CHECK(source IN ('LARGE','SMALL','PASS')),year INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('OPEN','CREDIT','ADJUST','REVERSE','HOLD','RELEASE','USE','CANCEL')),
        delta INTEGER NOT NULL,minutes INTEGER NOT NULL,reason TEXT NOT NULL,created_at TEXT NOT NULL,
        booking_id TEXT REFERENCES bookings(id),operator TEXT,original INTEGER UNIQUE REFERENCES hour_entries(id),
        training_id TEXT REFERENCES class_sessions(id),CHECK ((source='SMALL')=(year=0))) STRICT;
      CREATE INDEX hour_account ON hour_entries(player_id,source,year,id);
      CREATE INDEX hour_history ON hour_entries(player_id,id DESC);
      CREATE UNIQUE INDEX hour_booking_event ON hour_entries(booking_id,kind) WHERE booking_id IS NOT NULL;
      CREATE INDEX hour_due ON bookings(ends_at) WHERE hour_source IS NOT NULL AND status='CONFIRMED' AND approval_pending=0 AND hour_settled=0;
      CREATE INDEX hour_expired ON bookings(starts_at) WHERE hour_source IS NOT NULL AND status='CONFIRMED' AND approval_pending=1 AND hour_settled=0;
      CREATE INDEX hour_holds ON bookings(player_id,hour_source,hour_year) WHERE status='CONFIRMED' AND hour_settled=0;
      UPDATE wechat_subscription_grants SET claimed_delivery=NULL WHERE claimed_delivery IN
        (SELECT id FROM notification_outbox WHERE kind LIKE 'BOOKING_%' AND status='PENDING');
      UPDATE notification_outbox SET status='SKIPPED',last_error='SUPERSEDED',superseded_at=CAST(unixepoch('subsec')*1000 AS INTEGER)
        WHERE kind LIKE 'BOOKING_%' AND status='PENDING';
      PRAGMA user_version=23;
    `);
  });
}

export function hasPass(db: DatabaseSync, player: string, year: number) {
  return !!db.prepare('SELECT 1 FROM annual_passes WHERE player_id=? AND year=?').get(player, year);
}
function bucket(db: DatabaseSync, player: string, source: HourSource, year: number, now: string) {
  const row = db
    .prepare(
      `SELECT coalesce(sum(delta),0) AS remaining,
      coalesce(-sum(CASE WHEN kind IN ('USE','CANCEL') OR (kind='ADJUST' AND delta<0)
        OR (kind='REVERSE' AND original IN (SELECT id FROM hour_entries WHERE player_id=? AND ((kind='ADJUST' AND delta<0) OR kind='USE')))
        THEN delta ELSE 0 END),0) AS used
      FROM hour_entries WHERE player_id=? AND source=? AND (source<>'PASS' OR year=?)`
    )
    .get(player, player, source, year)!;
  const held = Number(
    db
      .prepare(
        `SELECT coalesce(sum(points),0) AS n FROM bookings WHERE player_id=? AND hour_source=? AND (hour_source<>'PASS' OR hour_year=?)
    AND status='CONFIRMED' AND hour_settled=0 AND hour_waived=0 AND (cancel_request_id IS NOT NULL OR approval_pending=0 OR starts_at>?)`
      )
      .get(player, source, year, now)?.n
  );
  return {
    remaining: Number(row.remaining),
    used: Number(row.used),
    held,
    available: Number(row.remaining) - held
  };
}
// Restrict both aggregates to the requested players. A directory page and a single wallet use the same read.
export function summaries(db: DatabaseSync, ids: string[], year: number, now: string, withBreakdown = false) {
  const result = new Map<string, HoursSummary>();
  const empty = () => ({ remaining: 0, available: 0, held: 0, used: 0 });
  for (const id of ids) result.set(id, { year, annual: false, passUsed: 0, large: empty(), small: empty() });
  if (!ids.length) return result;
  const keys = JSON.stringify(ids);
  // A reversal offsets the original category, including a settled lesson transferred to another source.
  const breakdown = withBreakdown ? `,
        sum(CASE WHEN coalesce(orig.kind,e.kind)='CREDIT' THEN e.delta ELSE 0 END) AS purchased,
        -sum(CASE WHEN coalesce(orig.kind,e.kind) IN ('USE','CANCEL') THEN e.delta ELSE 0 END) AS charged` : '';
  const rows = db
    .prepare(
      `WITH scope(id) AS (SELECT value FROM json_each(?)),
    amounts AS (
      SELECT e.player_id,e.source,sum(e.delta) AS remaining,
        -sum(CASE WHEN e.kind IN ('USE','CANCEL') OR (e.kind='ADJUST' AND e.delta<0)
          OR (e.kind='REVERSE' AND orig.kind IN ('ADJUST','USE') AND orig.delta<0) THEN e.delta ELSE 0 END) AS used${breakdown}
      FROM scope JOIN hour_entries e ON e.player_id=scope.id LEFT JOIN hour_entries orig ON orig.id=e.original
      WHERE e.source<>'PASS' OR e.year=? GROUP BY e.player_id,e.source),
    holds AS (SELECT b.player_id,b.hour_source AS source,sum(b.points) AS held FROM scope JOIN bookings b ON b.player_id=scope.id
      WHERE b.status='CONFIRMED' AND b.hour_settled=0 AND b.hour_waived=0 AND (b.hour_source<>'PASS' OR b.hour_year=?) AND (b.cancel_request_id IS NOT NULL OR b.approval_pending=0 OR b.starts_at>?)
      GROUP BY b.player_id,b.hour_source),
    sources(source) AS (VALUES ('PASS'),('LARGE'),('SMALL'))
    SELECT scope.id,sources.source,a.remaining,a.used,h.held,ap.year AS annual
      ${withBreakdown ? ',a.purchased,a.charged' : ''} FROM scope CROSS JOIN sources
    LEFT JOIN amounts a ON a.player_id=scope.id AND a.source=sources.source
    LEFT JOIN holds h ON h.player_id=scope.id AND h.source=sources.source
    LEFT JOIN annual_passes ap ON ap.player_id=scope.id AND ap.year=?`
    )
    .all(keys, year, year, now, year);
  for (const row of rows) {
    const account = result.get(String(row.id))!;
    if (row.source === 'PASS') {
      account.annual = !!row.annual;
      account.passUsed = Number(row.used);
      continue;
    }
    const remaining = Number(row.remaining), held = Number(row.held), used = Number(row.used);
    const key = row.source === 'LARGE' ? 'large' : 'small';
    account[key] = { remaining, held, used, available: remaining - held };
    if (withBreakdown) {
      const purchased = Number(row.purchased), charged = Number(row.charged);
      account[key].breakdown = { purchased, added: remaining + used - purchased, charged, deducted: used - charged };
    }
  }
  return result;
}
export function hoursSummary(db: DatabaseSync, player: string, year: number, now: string): HoursSummary {
  return summaries(db, [player], year, now).get(player)!;
}
export function hoursPage(db: DatabaseSync, player: string, year: number, now: string, before: number | null) {
  const rows = db
    .prepare(
      `SELECT e.id,e.kind,e.source,e.year,e.delta,e.minutes,e.reason,e.created_at AS createdAt,
    e.original, orig.id AS reversedBy, coalesce(s.title,b.title) AS trainingTitle,coalesce(s.starts_at,b.starts_at) AS trainingStart
    FROM hour_entries e LEFT JOIN hour_entries orig ON orig.original=e.id LEFT JOIN bookings b ON b.id=e.booking_id
    LEFT JOIN class_sessions s ON s.id=e.training_id WHERE e.player_id=? AND (e.year=? OR e.source<>'PASS')
    AND (? IS NULL OR e.id<?) ORDER BY e.id DESC LIMIT 26`
    )
    .all(player, year, before, before);
  const more = rows.length > 25;
  if (more) rows.pop();
  const summary = summaries(db, [player], year, now, true).get(player)!;
  // The name badge follows the current year even when viewing another year's pass.
  const currentYear = trainingYear(now);
  const currentAnnual = Number(year === currentYear ? summary.annual : hasPass(db, player, currentYear));
  return { ...summary, currentAnnual, entries: rows, next: more ? rows.at(-1)!.id : null };
}
export function bookingEvent(
  db: DatabaseSync,
  id: string,
  kind: 'HOLD' | 'USE' | 'CANCEL' | 'RELEASE',
  delta: number,
  now: string,
  actor: string | null = null,
  reason?: string
) {
  db.prepare(
    `INSERT INTO hour_entries(player_id,source,year,kind,delta,minutes,reason,created_at,booking_id,operator,cycle)
    SELECT player_id,hour_source,hour_year,?,?,points,coalesce(?,title),?,id,?,hour_cycle FROM bookings WHERE id=? AND hour_source IS NOT NULL AND hour_waived=0`
  ).run(kind, delta, reason ?? null, now, actor, id);
}
export function settleDue(db: DatabaseSync, now: string) {
  const due =
    "hour_source IS NOT NULL AND status='CONFIRMED' AND approval_pending=0 AND hour_settled=0 AND cancel_request_id IS NULL AND ends_at<=?";
  const expired =
    "hour_source IS NOT NULL AND status='CONFIRMED' AND approval_pending=1 AND hour_settled=0 AND cancel_request_id IS NULL AND starts_at<=?";
  if (
    !db
      .prepare(
        'SELECT EXISTS(SELECT 1 FROM bookings WHERE ' +
          due +
          ') OR EXISTS(SELECT 1 FROM bookings WHERE ' +
          expired +
          ') AS pending'
      )
      .get(now, now)?.pending
  )
    return;
  asSystem('settlement', () => transaction(db, () => {
    const released = db
      .prepare('UPDATE bookings SET hour_settled=1 WHERE ' + expired + ' RETURNING id,starts_at')
      .all(now);
    for (const row of released) bookingEvent(db, String(row.id), 'RELEASE', 0, String(row.starts_at), 'system:expire');
    const rows = db
      .prepare('UPDATE bookings SET hour_settled=1 WHERE ' + due + ' RETURNING id,points,ends_at')
      .all(now);
    for (const row of rows) bookingEvent(db, String(row.id), 'USE', -Number(row.points), String(row.ends_at), 'system:settle');
  }));
}
export function postHours(
  db: DatabaseSync,
  player: string,
  body: Record<string, unknown>,
  actor: string,
  now: string
) {
  if (!db.prepare('SELECT 1 FROM children WHERE player_id=?').get(player))
    throw new ApiError(409, 'CHILD_PROFILE_REQUIRED', '请先完成队员建档');
  requireWritablePlayer(db, player);
  const reason = requiredText(body.reason, 100);
  const kind = body.kind;
  let source = body.source,
    year = source === 'SMALL' ? 0 : source === 'LARGE' ? trainingYear(now) : body.year,
    delta = 0,
    original: number | null = null,
    trainingId: string | null = null;
  if (kind === 'REVERSE') {
    original = integer(body.original, 1, Number.MAX_SAFE_INTEGER);
    const entry = db
      .prepare(
        `SELECT * FROM hour_entries WHERE player_id=? AND id=? AND kind IN ('CREDIT','ADJUST','OPEN')
       AND NOT EXISTS(SELECT 1 FROM hour_entries WHERE original=?)`
      )
      .get(player, original, original);
    if (!entry) throw new ApiError(409, 'NOT_REVERSIBLE', '记录已撤销或不能撤销');
    source = entry.source;
    year = entry.year;
    delta = -Number(entry.delta);
    if (source === 'PASS') {
      if (
        db
          .prepare(
            "SELECT 1 FROM bookings WHERE player_id=? AND hour_year=? AND hour_source='PASS' AND status='CONFIRMED' LIMIT 1"
          )
          .get(player, Number(year))
      )
        throw new ApiError(409, 'PASS_IN_USE', '这张年卡已有预约或使用记录');
      db.prepare('DELETE FROM annual_passes WHERE player_id=? AND year=?').run(player, Number(year));
    }
  } else if (kind === 'OPEN' && source === 'PASS') {
    year = integer(year, 2000, 2100);
    if (hasPass(db, player, Number(year))) throw new ApiError(409, 'PASS_EXISTS', '队员该年度的年卡已开通');
    db.prepare('INSERT INTO annual_passes VALUES (?,?)').run(player, Number(year));
  } else {
    source = classKind(source);
    if (kind !== 'CREDIT' && kind !== 'ADJUST') throw new ApiError(400, 'INVALID_ENTRY', '请选择课时操作');
    delta = integer(body.minutes, kind === 'ADJUST' ? -600000 : 1, 600000, '课时数量须精确到分钟');
    if (!delta) throw new ApiError(400, 'INVALID_ENTRY', '课时数量不能为零');
    if (body.trainingId) {
      trainingId = requiredText(body.trainingId);
      const lesson = db
        .prepare(
          'SELECT starts_at FROM class_sessions WHERE id=? AND class_kind=? AND ends_at<=? AND deleted_at IS NULL'
        )
        .get(trainingId, String(source), now);
      if (
        kind !== 'ADJUST' ||
        delta >= 0 ||
        !lesson
      )
        throw new ApiError(400, 'INVALID_TRAINING', '请选择同一班型已结束的训练');
    }
  }
  const fiscalYear = source === 'SMALL' ? 0 : integer(year, 2000, 2100);
  if (
    delta < 0 &&
    source !== 'PASS' &&
    bucket(db, player, source as HourSource, fiscalYear, now).available + delta < 0
  )
    throw new ApiError(409, 'INSUFFICIENT_HOURS', '该账户可预约课时不足');
  const entry = db
    .prepare(
      `INSERT INTO hour_entries(player_id,source,year,kind,delta,minutes,reason,created_at,operator,original,training_id)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`
    )
    .run(
      player,
      String(source),
      fiscalYear,
      String(kind),
      delta,
      Math.abs(delta),
      reason,
      now,
      actor,
      original,
      trainingId
    );
  audit(db, actor, 'HOURS_' + kind, String(entry.lastInsertRowid), now);
  return { id: Number(entry.lastInsertRowid) };
}
export function bookingFunding(db: DatabaseSync, player: string, kind: ClassKind, start: string, now: string) {
  const year = trainingYear(start);
  const source: HourSource = kind === 'LARGE' && hasPass(db, player, year) ? 'PASS' : kind;
  const hourYear = source === 'SMALL' ? 0 : year;
  return {
    source,
    hourYear,
    availableMinutes: source === 'PASS' ? null : bucket(db, player, source, hourYear, now).available
  };
}
