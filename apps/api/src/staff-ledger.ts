import type { DatabaseSync } from 'node:sqlite';
import { ApiError } from './booking.ts';
import { requiredText } from './input.ts';

export const pastTrainingSql = `SELECT id,title,starts_at AS startsAt FROM class_sessions
  WHERE class_kind IS NOT NULL AND deleted_at IS NULL AND status='PUBLISHED' AND ends_at<=?`;

export function ledgerChoices(db: DatabaseSync, player: string | null, now: string, after: unknown) {
  const source = player === null ? pastTrainingSql :
    'SELECT id, title, starts_at AS startsAt FROM bookings WHERE player_id = ? AND hour_source IS NOT NULL';
  const params = player === null ? [now] : [player];
  const cursor = after === undefined ? null : requiredText(after, 256);
  const separator = cursor?.indexOf('|') ?? -1;
  if (cursor && separator < 1) throw new ApiError(400, 'INVALID_CURSOR', '请重新加载可关联的记录');
  const rows = db.prepare('SELECT id, title, startsAt FROM (' + source + ') ' +
    (cursor ? 'WHERE (startsAt, id) < (?, ?) ' : '') + 'ORDER BY startsAt DESC, id DESC LIMIT 26')
    .all(...params, ...(cursor ? [cursor.slice(0, separator), cursor.slice(separator + 1)] : [])) as
    { id: string; title: string; startsAt: string }[];
  const more = rows.length > 25;
  if (more) rows.pop();
  const last = rows.at(-1);
  return { rows, next: more && last ? last.startsAt + '|' + last.id : null };
}
