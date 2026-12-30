import type { DatabaseSync } from 'node:sqlite';
import type { InternalTraining } from '../../../packages/shared/contracts.js';
import type { ManualNoticeDraft } from './manual-notices.ts';
import { dateAt, venueDate } from './time.ts';

// The newer-revision check deliberately spans all dates and states. Moving a
// notice to another week or taking it off the agenda must hide its old slots.
const active = `n.scheduled=1 AND NOT EXISTS (
  SELECT 1 FROM manual_training_notices newer
  WHERE newer.notice_id=n.notice_id AND newer.revision>n.revision
)`;
const assigned = `EXISTS (
  SELECT 1 FROM json_each(n.draft,'$.coaches') c WHERE json_extract(c.value,'$.id')=?
)`;

export function trainingInstant(date: string, time: string) {
  const [hour, minute] = time.split(':').map(Number);
  return dateAt(date, hour * 60 + minute);
}

// Called inside the same write transaction as the new class or notice.
// Intervals are half-open, so back-to-back sessions need no artificial gap.
export function coachConflict(db: DatabaseSync, coachId: string, startsAt: string, endsAt: string,
  exclude: { classId?: string; noticeId?: string } = {}) {
  if (db.prepare(`SELECT 1 FROM class_coach_assignments a JOIN class_sessions s ON s.id=a.class_id
    WHERE a.coach_id=? AND s.status='PUBLISHED' AND s.deleted_at IS NULL AND s.starts_at<? AND s.ends_at>? AND s.id<>?
    LIMIT 1`).get(coachId, endsAt, startsAt, exclude.classId ?? '')) return true;
  const day = venueDate(startsAt);
  const candidates = db.prepare(`SELECT json_extract(n.draft,'$.periods') AS periods FROM manual_training_notices n
    WHERE ${active} AND json_extract(n.draft,'$.date')=? AND n.notice_id<>? AND ${assigned}`);
  for (const row of candidates.iterate(day, exclude.noticeId ?? '', coachId)) {
    const periods = JSON.parse(String(row.periods)) as ManualNoticeDraft['periods'];
    if (periods.some(p => trainingInstant(day, p.start) < endsAt && trainingInstant(day, p.end) > startsAt)) return true;
  }
  return false;
}

export function internalTrainings(db: DatabaseSync, from: string, to: string, coachId?: string): InternalTraining[] {
  const rows = db.prepare(`SELECT n.notice_id, n.revision, n.draft FROM manual_training_notices n
    WHERE ${active} AND json_extract(n.draft,'$.date') BETWEEN ? AND ? ${coachId === undefined ? '' : 'AND ' + assigned}
    ORDER BY json_extract(n.draft,'$.date'), n.notice_id`).all(from, to, ...(coachId === undefined ? [] : [coachId]));
  const result: InternalTraining[] = [];
  for (const row of rows) {
    const { date, title, venue, coaches, periods } = JSON.parse(String(row.draft)) as ManualNoticeDraft;
    const noticeId = String(row.notice_id);
    const coachIds = coaches.map(c => c.id);
    const coachName = coaches.map(c => c.name).join('、');
    periods.forEach(({ start, end, items }, index) => {
      // Only the confirmed items for this slot, never raw notes, prompts or warnings.
      const trainingPlan = items.map(({ title, details }, i) =>
        [`${i + 1}. ${title}`, ...details].join('\n')).join('\n');
      result.push({
        type: 'INTERNAL', id: noticeId + '-' + index, noticeId, revision: Number(row.revision),
        date, title, venue, coachIds, coachName, trainingPlan, periodCount: periods.length,
        startsAt: trainingInstant(date, start), endsAt: trainingInstant(date, end)
      });
    });
  }
  return result.sort((a, b) => a.startsAt.localeCompare(b.startsAt));
}
