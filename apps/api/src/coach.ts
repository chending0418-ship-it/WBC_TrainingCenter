import type { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance } from 'fastify';
import type { CoachLesson, CoachSchedule } from '../../../packages/shared/contracts.js';
import { coachPhoto, coachSurname } from './staff-coaches.ts';
import { internalTrainings } from './internal-training.ts';
import { ApiError } from './booking.ts';
import { dateInput, object, requiredText } from './input.ts';
import { roleSessions } from './role-session.ts';
import type { Authorize } from './wechat-auth.ts';
import { addDays, dateAt, venueDate, weekday } from './time.ts';

type LessonRow = Omit<CoachLesson, 'childNames' | 'bookedCount'> & { childName: string | null; annual:number };

export function registerCoachRoutes(app: FastifyInstance, db: DatabaseSync, clock: () => Date, demo: boolean, authorizeWechat?: Authorize) {
  const sessions = roleSessions('COACH', clock, '请重新登录教练端');

  if (demo) {
    app.get('/api/dev/coach-profiles', async () => db.prepare(`
      SELECT 'coach-' || id AS profile, name FROM coaches WHERE enabled = 1 ORDER BY name
    `).all());
    app.post('/api/dev/coach-session', async request => {
      const profile = requiredText(object(request.body).profile);
      const coachId = profile.startsWith('coach-') ? profile.slice(6) : '';
      if (!coachId || !db.prepare('SELECT 1 FROM coaches WHERE id = ? AND enabled = 1').get(coachId)) {
        throw new ApiError(400, 'VALIDATION_ERROR', '该演示教练不可登录');
      }
      return sessions.create(coachId);
    });
    app.delete('/api/dev/coach-session', async (request, reply) => {
      sessions.revoke(request.headers.authorization);
      return reply.code(204).send();
    });
  }

  app.get('/api/coach-avatars/:key', async (request, reply) => {
    const key = requiredText(object(request.params).key, 64);
    const row = db.prepare('SELECT avatar_jpeg FROM coaches WHERE avatar_key=? AND enabled=1 LIMIT 1').get(key);
    if (!row) throw new ApiError(404, 'NOT_FOUND', '未找到教练照片');
    return reply.type('image/jpeg').header('Cache-Control','private, max-age=86400').send(Buffer.from(row.avatar_jpeg as Uint8Array));
  });
  app.put('/api/coach/me/avatar', { bodyLimit:512 * 1024 }, async request => {
    const id = (authorizeWechat ?? sessions.authorize)(request.headers.authorization).subject;
    if (!id) throw new ApiError(403,'NO_COACH_PROFILE','请先绑定本人教练档案');
    const photo = await coachPhoto(object(request.body).image);
    if (!photo) throw new ApiError(400,'INVALID_IMAGE','请选择照片');
    if (!db.prepare('UPDATE coaches SET avatar_key=?,avatar_jpeg=? WHERE id=? AND enabled=1').run(photo.key,photo.jpeg,id).changes)
      throw new ApiError(404,'NOT_FOUND','未找到当前教练');
    return { avatarKey:photo.key };
  });

  app.get('/api/coach/me/schedule', async (request): Promise<CoachSchedule> => {
    const coachId = (authorizeWechat ?? sessions.authorize)(request.headers.authorization).subject;
    const period = object(request.query).period ?? 'today';
    if (period !== 'today' && period !== 'week') throw new ApiError(400, 'VALIDATION_ERROR', '请选择今日或本周');
    const coach = db.prepare('SELECT name,avatar_key FROM coaches WHERE id = ? AND enabled = 1').get(coachId);
    if (coachId && !coach) throw new ApiError(404, 'NOT_FOUND', '未找到当前教练');

    const today = venueDate(clock());
    const anchor = object(request.query).date === undefined ? today : dateInput(object(request.query).date);
    const from = period === 'today' ? today : addDays(anchor, -((weekday(anchor) + 6) % 7));
    const to = period === 'today' ? today : addDays(from, 6);
    const agenda = object(request.query).includeInternal === '1'
      ? { internalTrainings: coach && coachId ? internalTrainings(db, from, to, coachId) : [] } : {};
    if (!coach) return { coachName: '', avatarKey: null, from, to, lessons: [], ...agenda };
    const lower = dateAt(from);
    const upper = dateAt(addDays(to, 1));
    const rows = db.prepare(`
      SELECT s.id, 'GROUP' AS type, s.class_kind AS classKind, s.status, s.title, s.training_plan AS trainingPlan, s.venue, s.starts_at AS startsAt, s.ends_at AS endsAt, child.name AS childName, EXISTS(SELECT 1 FROM annual_passes ap WHERE ap.player_id=b.player_id AND ap.year=CAST(strftime('%Y',s.starts_at,'+8 hours') AS INTEGER)) AS annual
      FROM class_coach_assignments a JOIN class_sessions s ON s.id = a.class_id
      LEFT JOIN bookings b ON b.class_id = s.id AND b.status = 'CONFIRMED' AND b.approval_pending = 0
      LEFT JOIN children child ON child.player_id = b.player_id
      WHERE a.coach_id = ? AND s.deleted_at IS NULL AND (s.status = 'PUBLISHED' OR s.starts_at <= ?) AND s.starts_at >= ? AND s.starts_at < ?
      ORDER BY s.starts_at, s.id, childName
    `).all(coachId, clock().toISOString(), lower, upper) as unknown as LessonRow[];
    const lessons = new Map<string, CoachLesson>();
    for (const { childName, annual, ...lesson } of rows) {
      const key = lesson.type + '-' + lesson.id;
      let item = lessons.get(key);
      if (!item) {
        item = { ...lesson, childNames: [], attendees:[], bookedCount: 0 };
        lessons.set(key, item);
      }
      if (childName !== null) {
        item.childNames.push(childName);
        item.attendees!.push({name:childName,annual:!!annual});
        item.bookedCount++;
      }
    }
    return { coachName: String(coach.name), surname: coachSurname(String(coach.name)), avatarKey: coach.avatar_key as string | null, from, to, lessons: [...lessons.values()], ...agenda };
  });
}
