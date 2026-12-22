import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ClassKind, ConversionPreview, ConversionSeat, HourSource } from '../../../packages/shared/contracts.js';
import { ApiError } from './booking.ts';
import { audit } from './database.ts';
import { requiredText } from './input.ts';
import { bookingEvent, summaries, trainingYear } from './training-hours.ts';

type StoredSeat = {
  id: string;
  player: string;
  name: string;
  jersey: string | null;
  source: HourSource;
  year: number;
  previous: ConversionSeat['previous'];
  previousDebt: number | null;
  writable: number;
  pending: number;
  cancelling: string | null;
  settled: number;
  waived: number;
  cycle: number;
  points: number;
};
type ClassInfo = Pick<ConversionPreview, 'id' | 'title' | 'startsAt' | 'endsAt' | 'from' | 'minutes'>;

function inspect(db: DatabaseSync, id: string, now: string) {
  const lesson = db
    .prepare(
      `SELECT id,title,starts_at AS startsAt,ends_at AS endsAt,class_kind AS "from",points AS minutes
    FROM class_sessions WHERE id=? AND status='PUBLISHED' AND deleted_at IS NULL AND class_kind IS NOT NULL`
    )
    .get(id) as unknown as ClassInfo | undefined;
  if (!lesson) throw new ApiError(409, 'CLASS_UNAVAILABLE', '班次已停开或不存在，请返回排课管理核对');
  const to: ClassKind = lesson.from === 'SMALL' ? 'LARGE' : 'SMALL';
  const year = trainingYear(lesson.startsAt);
  const rows = db
    .prepare(
      `SELECT b.id,b.player_id AS player,c.name,c.jersey_number AS jersey,
    b.hour_source AS source,b.hour_year AS year,b.approval_pending AS pending,b.cancel_request_id AS cancelling,
    b.hour_settled AS settled,b.hour_waived AS waived,b.hour_cycle AS cycle,b.points,
    cs.decision AS previous,cs.debt AS previousDebt,(p.archived_at IS NULL AND r.status IS NOT 'RETURNED') AS writable
    FROM bookings b JOIN children c ON c.player_id=b.player_id JOIN players p ON p.id=b.player_id
    LEFT JOIN registrations r ON r.player_id=b.player_id
    LEFT JOIN conversion_seats cs ON cs.booking_id=b.id AND cs.conversion_id=(
      SELECT max(id) FROM class_conversions WHERE class_id=?
    )
    WHERE b.class_id=? AND b.status='CONFIRMED' AND NOT (b.approval_pending=1 AND b.hour_settled=1)
    ORDER BY b.created_at,b.id`
    )
    .all(id, id) as unknown as StoredSeat[];
  if (rows.some((b) => !b.source || b.points !== lesson.minutes))
    throw new ApiError(409, 'BILLING_MISMATCH', '原预约计费信息不一致，请核对课时流水');
  const wallets = summaries(
    db,
    rows.map((row) => row.player),
    year,
    now
  );
  const seats = rows.map((row): ConversionSeat => {
    const wallet = wallets.get(row.player)!;
    const target = to === 'LARGE' && wallet.annual ? 'PASS' : to;
    const available = target === 'PASS' ? null : wallet[target === 'LARGE' ? 'large' : 'small'].available;
    const unchanged = !row.waived && row.source === target;
    return {
      bookingId: row.id,
      name: row.name,
      jersey: row.jersey,
      state: row.cancelling ? 'CANCELLING' : row.pending ? 'PENDING' : row.settled ? 'SETTLED' : 'HELD',
      previous: row.previous,
      previousDebt: row.previousDebt ?? 0,
      source: row.source,
      waived: !!row.waived,
      target,
      available,
      unchanged,
      shortage: unchanged || available === null ? 0 : Math.max(0, row.points - Math.max(0, available))
    };
  });
  const last = db
    .prepare(
      `SELECT h.id,h.created_at AS createdAt,h.reason,h.actor,h.from_kind AS "from",h.to_kind AS "to",
      count(CASE WHEN s.decision='DEBT' THEN 1 END) AS debts,
      count(CASE WHEN s.decision='WAIVE' THEN 1 END) AS waived,
      count(CASE WHEN s.decision='KEEP' THEN 1 END) AS kept
    FROM class_conversions h LEFT JOIN conversion_seats s ON s.conversion_id=h.id
    WHERE h.id=(SELECT max(id) FROM class_conversions WHERE class_id=?) GROUP BY h.id`
    )
    .get(id) as unknown as ConversionPreview['last'];
  const phase = now < lesson.startsAt ? 'BEFORE' : now < lesson.endsAt ? 'DURING' : 'AFTER';
  // Bind the ordering, price, phase, roster and account state to this exact confirmation.
  const revision = createHash('sha256')
    .update(JSON.stringify([lesson, rows, seats, phase, last]))
    .digest('hex');
  const preview: ConversionPreview = { ...lesson, to, phase, seats, last: last ?? null, revision };
  return { preview, rows, year };
}

export function previewConversion(db: DatabaseSync, id: string, now: string) {
  return inspect(db, id, now).preview;
}

export function conversionInput(body: Record<string, unknown>) {
  if (!body.reason || typeof body.reason !== 'string' || !body.reason.trim())
    throw new ApiError(400, 'REASON_REQUIRED', '请填写转换原因');
  // One character per preview row keeps a full 500-seat submission under the API body limit.
  if (typeof body.choices !== 'string' || !/^[TDWK]{0,500}$/.test(body.choices))
    throw new ApiError(400, 'CHOICE_REQUIRED', '请逐人选择课时不足时的处理方式');
  return {
    revision: requiredText(body.revision, 64),
    reason: requiredText(body.reason),
    choices: body.choices,
    confirmDebt: body.confirmDebt === true,
    confirmKeep: body.confirmKeep === true
  };
}

// Caller owns the BEGIN IMMEDIATE transaction, including the retry key and the audit records.
export function convertClass(
  db: DatabaseSync,
  id: string,
  input: ReturnType<typeof conversionInput>,
  actor: string,
  now: string
) {
  const { preview, rows, year } = inspect(db, id, now);
  const { revision, seats, from, to, minutes } = preview;
  if (input.revision !== revision) throw new ApiError(409, 'CONVERSION_CHANGED', '班次、名单或课时已变化，请重新核对');
  if (!rows.length) throw new ApiError(409, 'NO_BOOKINGS', '没有需要转换的预约');
  if (
    input.choices.length !== rows.length ||
    seats.some((s, i) => (s.shortage ? input.choices[i] === 'T' : input.choices[i] !== 'T'))
  )
    throw new ApiError(400, 'CHOICE_REQUIRED', '请逐人核对课时不足的队员，其他队员按新课型结算');
  if (input.choices.includes('D') && !input.confirmDebt)
    throw new ApiError(400, 'DEBT_CONFIRMATION_REQUIRED', '请俱乐部管理员明确确认欠课时及后续同类充值抵扣');
  if (input.choices.includes('K') && !input.confirmKeep)
    throw new ApiError(400, 'CONSENT_REQUIRED', '保留原计费前请确认已征得家长同意');
  const cycle = Number(
    db
      .prepare(
        `INSERT INTO class_conversions(class_id,from_kind,to_kind,minutes,reason,actor,created_at)
    VALUES(?,?,?,?,?,?,?)`
      )
      .run(id, from, to, minutes, input.reason, actor, now).lastInsertRowid
  );
  const record = db.prepare(`INSERT INTO conversion_seats(conversion_id,booking_id,previous_cycle,old_source,old_year,
    old_waived,source,year,settled,decision,debt) VALUES(?,?,?,?,?,?,?,?,?,?,?)`);
  const reverse =
    db.prepare(`INSERT INTO hour_entries(player_id,source,year,kind,delta,minutes,reason,created_at,booking_id,operator,original,cycle)
    SELECT player_id,source,year,'REVERSE',-delta,minutes,?,?,booking_id,?,id,cycle FROM hour_entries
    WHERE booking_id=? AND cycle=? AND kind='USE' AND source=? AND year=? AND delta=?`);
  const update = db.prepare('UPDATE bookings SET hour_source=?,hour_year=?,hour_waived=?,hour_cycle=? WHERE id=?');
  const choices = { D: 'DEBT', W: 'WAIVE', K: 'KEEP', T: 'TRANSFER' } as const;
  for (const [i, row] of rows.entries()) {
    if (!row.writable) throw new ApiError(409, 'PLAYER_UNAVAILABLE', '名单中有已退回或已归档的队员，整班未转换');
    const seat = seats[i];
    const decision = seat.unchanged ? 'UNCHANGED' : choices[input.choices[i] as keyof typeof choices];
    const keep = decision === 'KEEP' || decision === 'UNCHANGED';
    const source = keep ? row.source : seat.target;
    const newYear = keep ? row.year : source === 'SMALL' ? 0 : year;
    const waived = decision === 'WAIVE';
    record.run(
      cycle,
      row.id,
      row.cycle,
      row.source,
      row.year,
      row.waived,
      source,
      newYear,
      row.settled,
      decision,
      decision === 'DEBT' ? seat.shortage : 0
    );
    if (keep) continue;
    if (!row.waived) {
      if (row.settled) {
        if (
          reverse.run('转课冲正 · ' + preview.title, now, actor, row.id, row.cycle, row.source, row.year, -minutes)
            .changes !== 1
        )
          throw new ApiError(409, 'BILLING_MISMATCH', '原结算记录不一致，整班未转换');
      } else bookingEvent(db, row.id, 'RELEASE', 0, now, actor, '转课释放 · ' + preview.title);
    }
    update.run(source, newYear, Number(waived), cycle, row.id);
    if (!waived) {
      const kind = row.settled ? 'USE' : 'HOLD';
      bookingEvent(
        db,
        row.id,
        kind,
        row.settled ? -minutes : 0,
        now,
        actor,
        (row.settled ? '转课结算' : '转课占用') + ' · ' + preview.title
      );
    }
  }
  db.prepare('UPDATE class_sessions SET class_kind=? WHERE id=?').run(to, id);
  db.prepare('UPDATE template_occurrences SET manual_override=1 WHERE class_id=?').run(id);
  audit(db, actor, 'CLASS_CONVERTED', id, now);
  return { conversionId: cycle, classKind: to, count: rows.length };
}
