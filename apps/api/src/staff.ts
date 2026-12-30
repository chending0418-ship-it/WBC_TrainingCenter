import { conversionInput, convertClass, previewConversion } from './class-conversion.ts';
import { classKind,hoursPage,hoursSummary,summaries,postHours,trainingYear,passExists } from './training-hours.ts';
import { randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ClassDraft, ClassPlan, CourseType, ManagedBooking, ManagedUser } from '../../../packages/shared/contracts.js';
import { ApiError, bookingPrice, bookingStatus, templateAllowsBooking } from './booking.ts';
import type { bookingService } from './booking.ts';
import { cancelInternalTraining } from './manual-notices.ts';
import { sessionRoster } from './class-coaches.ts';
import { audit, transaction } from './database.ts';
import { dateInput, expectedRevision, integer, jerseyNumberInput, ledgerWindow, object, requiredText, selection } from './input.ts';
import { announcementDraft, announcementPage, changeAnnouncement, publishAnnouncement } from './announcements.ts';
import { registerLinkAdmin } from './player-links.ts';
import { requireWritablePlayer, searchParents } from './parent-contact.ts';
import { registrations, reviewRegistration, saveManagedChild } from './registration.ts';
import { roleSessions } from './role-session.ts';
import { businessExport, schedulePreview } from './business-export.ts';
import { accountDirectory, saveRoles } from './account-roles.ts';
import { addCoach, coachPhoto, coachDraft, listCoaches, reorderCoaches, updateCoach } from './staff-coaches.ts';
import { pastTrainingSql, ledgerChoices } from './staff-ledger.ts';
import type { staffSchedule } from './staff-schedule.ts';
import { addDays, dateAt, venueDate, weekday } from './time.ts';
import type { Authorize } from './wechat-auth.ts';

const demoAdmin = 'local-admin';
const demoPassword = 'wbc-demo-2026';

function classDraft(body: Record<string, unknown>): ClassDraft {
  const duration = integer(body.duration, 1, 720, '课程时长须为 1 至 720 分钟');
  const courseTypeId = body.courseTypeId;
  const trainingPlan = body.trainingPlan;
  if (trainingPlan !== undefined && (typeof trainingPlan !== 'string' || trainingPlan.length > 500)) {
    throw new ApiError(400, 'VALIDATION_ERROR', '训练计划须为 500 字以内的文本');
  }
  let coachIds: string[] | undefined;
  if (body.coachIds !== undefined) {
    if (!Array.isArray(body.coachIds) || !body.coachIds.length) throw new ApiError(400, 'VALIDATION_ERROR', '请至少选择一位教练');
    coachIds = body.coachIds.map(id => requiredText(id));
    if (new Set(coachIds).size !== coachIds.length) throw new ApiError(400, 'VALIDATION_ERROR', '教练不能重复选择');
    if (body.coachId !== undefined && requiredText(body.coachId) !== coachIds[0]) {
      throw new ApiError(400, 'VALIDATION_ERROR', '首位教练与所选名单不一致');
    }
  }
  return {
    ...(courseTypeId === undefined ? {} : { courseTypeId: courseTypeId === null ? null : requiredText(courseTypeId) }),
    ...(trainingPlan === undefined ? {} : { trainingPlan: trainingPlan.trim() }),
    title: requiredText(body.title, 50), coachId: coachIds?.[0] ?? requiredText(body.coachId),
    ...(coachIds === undefined ? {} : { coachIds }),
    venue: requiredText(body.venue, 50), date: dateInput(body.date),
    startMinute: integer(body.startMinute, 0, 1440 - duration, '课程须在同一天结束'),
    duration, capacity: integer(body.capacity, 1, 500, '容量须为 1 至 500 人'),
    points: body.chargeMinutes === undefined ? Math.max(30,duration) :
      integer(body.chargeMinutes, 30, Number.MAX_SAFE_INTEGER, '本课程课时费用至少 0.5 小时，须能换算为整分钟'),
    ...(body.chargeMinutes === undefined ? {} : {chargeMinutes:Number(body.chargeMinutes)}), classKind:classKind(body.classKind)
  };
}

function classPlan(body: Record<string, unknown>): ClassPlan {
  const draft = classDraft(body);
  const weekdays = body.weekdays ?? [];
  const times = body.startMinutes ?? [draft.startMinute];
  if (!Array.isArray(weekdays) || weekdays.length > 7 || !Array.isArray(times) || times.length < 1 || times.length > 6) {
    throw new ApiError(400, 'VALIDATION_ERROR', '请填写有效的重复日期及开课时段');
  }
  const days = [...new Set(weekdays.map(day => integer(day, 0, 6)))].sort();
  const startMinutes = [...new Set(times.map(time => integer(time, 0, 1440 - draft.duration, '课程须在同一天结束')))]
    .sort((a, b) => a - b);
  return { ...draft, startMinute: days.length ? startMinutes[0] : draft.startMinute, weekdays: days, startMinutes };
}

export function registerStaffRoutes(
  app: FastifyInstance, db: DatabaseSync, clock: () => Date,
  booking: ReturnType<typeof bookingService>, schedule: ReturnType<typeof staffSchedule>, demo: boolean, authorizeWechat?: Authorize,
  authorizeWeb?: (header: string | undefined) => { subject: string } | undefined, appId = ''
) {
  const sessions = roleSessions('ADMIN', clock, '请先登录管理端');
  const accountRoles = accountDirectory(db, appId);
  if (demo) {
    const salt = randomBytes(16);
    const secret = scryptSync(process.env.WBC_ADMIN_PASSWORD ?? demoPassword, salt, 64);
    app.post('/api/admin/session', async request => {
      const password = object(request.body).password;
      if (typeof password !== 'string' || password.length > 128 || !timingSafeEqual(scryptSync(password, salt, 64), secret)) {
        throw new ApiError(401, 'INVALID_CREDENTIALS', '管理员密码错误');
      }
      return sessions.create(demoAdmin);
    });
  }

  function safeWrite<T>(key: string, action: string, data: unknown, write: () => T): T {
    return transaction(db, () => {
      const payload = JSON.stringify(data);
      const saved = db.prepare('SELECT action, payload, result FROM staff_requests WHERE request_key = ?').get(key);
      if (saved) {
        if (saved.action !== action || saved.payload !== payload) {
          throw new ApiError(409, 'REQUEST_KEY_REUSED', '请求与原操作不一致，请重新提交');
        }
        return JSON.parse(String(saved.result)) as T;
      }
      const result = write();
      db.prepare('INSERT INTO staff_requests VALUES (?, ?, ?, ?)').run(key, action, payload, JSON.stringify(result));
      return result;
    });
  }

  function courseTypeDraft(body: Record<string, unknown>) {
    const name = requiredText(body.name, 50);
    const maxStudents = integer(body.maxStudents, 1, 500, '人数上限须为 1 至 500 的整数');
    const refundPercent = body.refundPercent;
    if (typeof refundPercent !== 'number' || !Number.isFinite(refundPercent) || refundPercent < 0 || refundPercent > 100 ||
        Math.abs(refundPercent * 100 - Math.round(refundPercent * 100)) > 1e-8) {
      throw new ApiError(400, 'VALIDATION_ERROR', '退还比例须在 0% 到 100% 之间，最多两位小数');
    }
    return { name, maxStudents, refundPercent };
  }

  function insertCourseType(draft: Omit<CourseType, 'id'>): CourseType {
    if (db.prepare("SELECT 1 FROM course_types WHERE name = ? AND status = 'ACTIVE'").get(draft.name)) {
      throw new ApiError(409, 'COURSE_TYPE_EXISTS', '已存在同名课程类型');
    }
    const id = randomUUID();
    db.prepare('INSERT INTO course_types (id, name, max_students, refund_basis_points) VALUES (?, ?, ?, ?)')
      .run(id, draft.name, draft.maxStudents, Math.round(draft.refundPercent * 100));
    return { id, ...draft };
  }

  function users(): ManagedUser[] {
    return db.prepare(`
      SELECT u.id, c.name AS childName
      FROM active_players u LEFT JOIN children c ON c.player_id = u.id
      LEFT JOIN registrations r ON r.player_id=u.id WHERE r.status IS NOT 'RETURNED'
      ORDER BY u.id = 'parent' DESC, u.id
    `).all() as unknown as ManagedUser[];
  }

  function requireUser(id: string): void {
    if (!db.prepare('SELECT 1 FROM active_players WHERE id = ?').get(id)) {
      throw new ApiError(404, 'NOT_FOUND', '未找到该队员账户');
    }
  }

  function actor(request: FastifyRequest) {
    const header = request.headers.authorization;
    return (authorizeWeb?.(header) ?? (authorizeWechat ?? sessions.authorize)(header)).subject;
  }

  void app.register(async routes => {
    routes.addHook('preHandler', async request => { actor(request); });
    if (demo) {
      routes.delete('/session', async (request, reply) => {
        sessions.revoke(request.headers.authorization);
        return reply.code(204).send();
      });
    }
    registerLinkAdmin(routes,db,actor,clock,appId,demo);
    routes.get('/announcements', async request => announcementPage(db,object(request.query).before));
    routes.post('/announcements', async request => {
      const body = object(request.body), draft = announcementDraft(body);
      return safeWrite(requiredText(body.requestKey),'ANNOUNCEMENT_PUBLISH',draft,
        () => publishAnnouncement(db,draft,actor(request),clock().toISOString()));
    });
    routes.put('/announcements/:id', async request => {
      const id = integer(Number(object(request.params).id),1,Number.MAX_SAFE_INTEGER);
      const body = object(request.body), revision = integer(body.revision,1,Number.MAX_SAFE_INTEGER);
      const draft = body.withdraw === true ? null : announcementDraft(body);
      return safeWrite(requiredText(body.requestKey),'ANNOUNCEMENT_CHANGE',{id,revision,draft},
        () => changeAnnouncement(db,id,revision,draft,actor(request),clock().toISOString()));
    });
    routes.get('/context', async () => booking.scheduleContext());
    routes.get('/overview', async request => {
      const now = clock().toISOString();
      const date = venueDate(now);
      if (object(request.query).queue === '1') {
        const applications = db.prepare("SELECT count(*) AS total,min(submitted_at) AS first FROM active_registrations WHERE status='PENDING'").get();
        const bookings = db.prepare("SELECT count(*) AS total,min(starts_at) AS first FROM bookings WHERE status='CONFIRMED' AND (cancel_request_id IS NOT NULL OR (approval_pending=1 AND starts_at>?))").get(now);
        return { applications,bookings };
      }
      const pending = db.prepare(`
        SELECT COUNT(*) AS total FROM bookings WHERE status = 'CONFIRMED' AND (cancel_request_id IS NOT NULL OR (approval_pending = 1 AND starts_at > ?))
      `).get(now);
      const starts = dateAt(date);
      const ends = dateAt(addDays(date, 1));
      const classes = db.prepare(`
        SELECT COUNT(*) AS total FROM class_sessions s
        WHERE s.status = 'PUBLISHED' AND ${sessionRoster.enabled} AND ${templateAllowsBooking} AND s.starts_at >= ? AND s.starts_at < ?
      `).get(starts, ends);
      const appointments = db.prepare(`
        SELECT COUNT(*) AS total FROM bookings WHERE status = 'CONFIRMED' AND approval_pending = 0
          AND starts_at >= ? AND starts_at < ?
      `).get(starts, ends);
      const pendingRegistrations = Number(db.prepare("SELECT count(*) AS n FROM active_registrations WHERE status = 'PENDING'").get()?.n);
      return { pendingRegistrations, pending: Number(pending?.total), todayClasses: Number(classes?.total), todayAppointments: Number(appointments?.total) };
    });
    routes.get('/coaches', async () => listCoaches(db));
    routes.put('/coaches/order', { bodyLimit: 512 * 1024 }, async (request, reply) => {
      reorderCoaches(db, object(request.body), actor(request), clock().toISOString());
      return reply.code(204).send();
    });
    routes.get('/coaches/:id/photo/:key', async request => {
      const {id,key} = object(request.params);
      const row = db.prepare('SELECT avatar_jpeg FROM coaches WHERE id=? AND avatar_key=?').get(requiredText(id),requiredText(key,64));
      if (!row) throw new ApiError(404,'NOT_FOUND','未找到教练照片');
      return {image:'data:image/jpeg;base64,'+Buffer.from(row.avatar_jpeg as Uint8Array).toString('base64')};
    });
    routes.get('/coaches/:id', async request => {
      const coach = listCoaches(db, requiredText(object(request.params).id))[0];
      if (!coach) throw new ApiError(404,'NOT_FOUND','未找到该教练');
      return coach;
    });
    routes.post('/coaches', { bodyLimit: 512 * 1024 }, async request => {
      const body = object(request.body);
      const draft = coachDraft(body);
      const photo = await coachPhoto(body.image);
      return safeWrite(requiredText(body.requestKey), 'COACH_CREATED', {...draft, avatarKey:photo?.key},
        () => addCoach(db, draft, actor(request), clock().toISOString(), photo));
    });
    routes.put('/coaches/:id', { bodyLimit: 512 * 1024 }, async (request, reply) => {
      const body = object(request.body);
      if (typeof body.enabled !== 'boolean') throw new ApiError(400, 'VALIDATION_ERROR', '请选择教练状态');
      updateCoach(db, requiredText(object(request.params).id), coachDraft(body), body.enabled, actor(request), clock().toISOString(), await coachPhoto(body.image));
      return reply.code(204).send();
    });
    routes.get('/course-types', async () => db.prepare(`
      SELECT id, name, max_students AS maxStudents, refund_basis_points / 100.0 AS refundPercent
      FROM course_types WHERE status = 'ACTIVE' ORDER BY name
    `).all() as unknown as CourseType[]);
    routes.post('/course-types', async request => {
      const body = object(request.body);
      const draft = courseTypeDraft(body);
      return safeWrite(requiredText(body.requestKey), 'COURSE_TYPE_CREATED', draft, () => {
        const result = insertCourseType(draft);
        audit(db, actor(request), 'COURSE_TYPE_CREATED', result.id, clock().toISOString());
        return result;
      });
    });
    routes.put('/course-types/:id', async request => {
      const id = requiredText(object(request.params).id);
      const body = object(request.body);
      const draft = courseTypeDraft(body);
      return safeWrite(requiredText(body.requestKey), 'COURSE_TYPE_UPDATED', { id, ...draft }, () => {
        const old = db.prepare("SELECT * FROM course_types WHERE id = ? AND status = 'ACTIVE'").get(id);
        if (!old) throw new ApiError(409, 'COURSE_TYPE_CHANGED', '类型已修改或删除，请重新打开列表');
        if (old.name === draft.name && old.max_students === draft.maxStudents &&
            old.refund_basis_points === Math.round(draft.refundPercent * 100)) return { id, ...draft };
        db.prepare("UPDATE course_types SET status = 'REPLACED' WHERE id = ?").run(id);
        const result = insertCourseType(draft);
        db.prepare('UPDATE coaches SET private_course_type_id = ? WHERE private_course_type_id = ?')
          .run(draft.maxStudents === 1 ? result.id : null, id);
        audit(db, actor(request), 'COURSE_TYPE_UPDATED', id, clock().toISOString());
        return result;
      });
    });
    routes.delete('/course-types/:id', async (request, reply) => {
      const id = requiredText(object(request.params).id);
      transaction(db, () => {
        const row = db.prepare('SELECT status FROM course_types WHERE id = ?').get(id);
        if (!row) throw new ApiError(404, 'NOT_FOUND', '未找到课程类型');
        if (row.status === 'DELETED') return;
        if (row.status === 'REPLACED') throw new ApiError(409, 'COURSE_TYPE_CHANGED', '类型已修改，请重新打开列表');
        db.prepare("UPDATE course_types SET status = 'DELETED' WHERE id = ?").run(id);
        db.prepare('UPDATE coaches SET private_course_type_id = NULL WHERE private_course_type_id = ?').run(id);
        audit(db, actor(request), 'COURSE_TYPE_DELETED', id, clock().toISOString());
      });
      return reply.code(204).send();
    });
    routes.get('/schedule', async request => {
      const query = object(request.query);
      return schedule.lessons(dateInput(query.date), query.view === 'week' ? 7 : 1, query.includeInternal === '1');
    });
    routes.post('/internal-trainings/:id/cancel', async request =>
      cancelInternalTraining(db, request.params, request.body, actor(request), clock().toISOString()));
    routes.delete('/schedule/:type/:id', async (request, reply) => {
      const { type, id } = object(request.params);
      if (type !== 'GROUP' && type !== 'PRIVATE') throw new ApiError(400, 'VALIDATION_ERROR', '无效的课程类型');
      const { startsAt, bookedCount } = object(request.body);
      booking.deleteLesson(type, requiredText(id), actor(request), requiredText(startsAt), integer(bookedCount, 0, 500));
      return reply.code(204).send();
    });
    routes.get('/classes', async request => {
      const query = object(request.query);
      return schedule.list(dateInput(query.date), query.view === 'week' ? 7 : 1);
    });
    routes.post('/classes', async request => {
      const body = object(request.body);
      const plan = classPlan(body);
      return safeWrite(requiredText(body.requestKey), 'CLASS_CREATED', plan,
        () => schedule.add(plan, actor(request), clock().toISOString()));
    });
    routes.get('/class-templates', async () => schedule.templates());
    routes.put('/class-templates/:id', async request => {
      const id = requiredText(object(request.params).id);
      const body = object(request.body);
      const plan = classPlan(body);
      if (typeof body.enabled !== 'boolean') throw new ApiError(400, 'VALIDATION_ERROR', '请选择模板状态');
      const enabled = body.enabled;
      return safeWrite(requiredText(body.requestKey), 'TEMPLATE_UPDATED', { id, plan, enabled },
        () => schedule.reviseTemplate(id, plan, enabled, actor(request), clock().toISOString()));
    });
    routes.get('/class-sessions/:id/conversion', async request =>
      previewConversion(db,requiredText(object(request.params).id),clock().toISOString()));
    routes.post('/class-sessions/:id/conversion', async request => {
      const id = requiredText(object(request.params).id), body = object(request.body);
      const input = conversionInput(body), operator = actor(request);
      return safeWrite(requiredText(body.requestKey),'CLASS_CONVERTED',{ id,operator,...input },
        () => convertClass(db,id,input,operator,clock().toISOString()));
    });
    routes.put('/class-sessions/:id', async (request, reply) => {
      const id = requiredText(object(request.params).id);
      const body = object(request.body);
      if (body.status !== 'PUBLISHED' && body.status !== 'CLOSED') {
        throw new ApiError(400, 'VALIDATION_ERROR', '请选择班次状态');
      }
      schedule.update(id, classDraft(body), body.status, actor(request),body.expectedBookedCount===undefined?undefined:integer(body.expectedBookedCount,0,500));
      return reply.code(204).send();
    });
    routes.get('/users', async () => users());
    routes.get('/registrations', async request => {
      const { view,page,after } = object(request.query);
      return registrations(db, view, page === '1', after);
    });
    routes.post('/registrations/:id/review', async request => reviewRegistration(db, requiredText(object(request.params).id),
      request.body, actor(request), clock()));
    routes.get('/exports/:category', async (request, reply) => {
      const { category } = object(request.params);
      const query = object(request.query);
      if (category === 'schedule' && query.format === 'preview') return schedulePreview(db, query);
      const file = businessExport(db, category, query.format, query);
      return reply.type(file.type).header('Cache-Control', 'no-store')
        .header('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(file.filename)).send(file.body);
    });
    routes.get('/account-roles', async request => {
      const { q, role, page } = object(request.query);
      return accountRoles(q ? requiredText(q, 50) : '', role, page === undefined ? undefined : integer(Number(page), 1, 1_000_000));
    });
    routes.put('/account-roles/:id', async (request, reply) => {
      saveRoles(db, appId, requiredText(object(request.params).id), request.body, actor(request), clock().toISOString());
      return reply.code(204).send();
    });
    routes.get('/past-training', async request => {
      const now = clock().toISOString();
      const { view, after } = object(request.query);
      if (view === 'choices') return ledgerChoices(db, null, now, after);
      return db.prepare(pastTrainingSql + ' ORDER BY startsAt DESC, id LIMIT 25').all(now);
    });
    routes.put('/parents/:id/profile', async request => saveManagedChild(db, requiredText(object(request.params).id),
      request.body, actor(request), clock()));
    routes.put('/parents/:id/jersey', async (request, reply) => {
      const number = jerseyNumberInput(object(request.body).number);
      const id = requiredText(object(request.params).id);
      transaction(db, () => {
        requireWritablePlayer(db,id);
        if (!db.prepare('UPDATE children SET jersey_number = ? WHERE player_id = ?').run(number,id).changes)
          throw new ApiError(404, 'NOT_FOUND', '未找到队员档案');
      });
      return reply.code(204).send();
    });
    routes.get('/parents/:id', async request => {
      const id = requiredText(object(request.params).id);
      const [family] = searchParents(db, '', undefined, undefined, { id });
      if (!family) throw new ApiError(404, 'NOT_FOUND', '找不到该队员，请返回名单重新选择');
      return {...family,hours:hoursSummary(db,id,trainingYear(clock()),clock().toISOString())};
    });
    routes.get('/parents', async request => {
      const { q: query, status, profile, sort, page: rawPage, purpose } = object(request.query);
      const page = rawPage === undefined ? undefined : integer(Number(rawPage), 1, 1_000_000);
      const now=clock().toISOString();
      const matches = searchParents(db, query ? requiredText(query,50) : '', status, profile, { sort, page, booking:purpose==='booking' });
      const rows = matches.slice(0, 50);
      const accounts=summaries(db,rows.map(p=>p.id),trainingYear(now),now);
      const items = rows.map(p=>({...p,hours:accounts.get(p.id)}));
      return page ? { rows: items, hasNext: matches.length > rows.length } : items;
    });
    routes.get('/accounts/:id', async request => {
      const userId = requiredText(object(request.params).id);
      const identity=db.prepare(`SELECT c.name AS childName,c.jersey_number AS jerseyNumber,r.status AS registrationStatus
        FROM active_children c LEFT JOIN registrations r USING(player_id) WHERE c.player_id=?`).get(userId);
      if (!identity) throw new ApiError(404,'NOT_FOUND','未找到队员档案');
      return {...identity,...hoursPage(db,userId,integer(Number(object(request.query).year??trainingYear(clock())),2000,2100),clock().toISOString(),ledgerWindow(object(request.query)).before)};
    });
    routes.get('/accounts/:id/bookings', async request => {
      const userId = requiredText(object(request.params).id);
      requireUser(userId);
      const { limit, view, after } = object(request.query);
      if (view === 'choices') return ledgerChoices(db, userId, clock().toISOString(), after);
      return booking.bookings(userId,limit === undefined ? -1 : integer(Number(limit),1,100));
    });
    routes.post('/accounts/:id/ledger', async request => {
      const userId = requiredText(object(request.params).id);
      requireUser(userId);
      const body = object(request.body);
      const {requestKey,...instruction}=body;
      return safeWrite(requiredText(requestKey),'HOUR_ENTRY',{userId,...instruction},()=>postHours(db,userId,instruction,actor(request),clock().toISOString()));
    });
    routes.get('/bookings', async request => {
      const query = object(request.query);
      const now = clock().toISOString();
      const pendingOnly = query.pending === '1';
      const date = pendingOnly ? '' : dateInput(query.date);
      const weekly = !pendingOnly && query.view === 'week';
      const start = weekly ? addDays(date, -((weekday(date) + 6) % 7)) : date;
      const rows = db.prepare(`
        SELECT b.id, b.cancel_request_id AS cancelRequestId, b.last_denied_cancel_id AS deniedCancelId, b.type,b.hour_source AS source,b.hour_year AS hourYear, ${passExists('b.player_id',"CAST(strftime('%Y',b.starts_at,'+8 hours') AS INTEGER)")} AS annual, ${bookingStatus} AS status, b.title, COALESCE(b.group_coach_names, c.name) AS coachName, b.venue, ${bookingPrice}, b.player_id AS userId,
          b.starts_at AS startsAt, b.ends_at AS endsAt, child.name AS childName,
          EXISTS(SELECT 1 FROM audit_logs WHERE entity_id = b.id AND action = 'BOOKING_CREATED') AS staffCreated,
          EXISTS(SELECT 1 FROM audit_logs WHERE entity_id = b.id AND action = 'BOOKING_CANCELLED') AS staffCancelled
        FROM bookings b JOIN coaches c ON c.id = b.coach_id JOIN children child ON child.player_id = b.player_id
        WHERE b.hour_source IS NOT NULL AND ${pendingOnly ? "b.status = 'CONFIRMED' AND (b.cancel_request_id IS NOT NULL OR (b.approval_pending = 1 AND b.starts_at > ?))" : 'b.starts_at >= ? AND b.starts_at < ?'}
        ORDER BY b.starts_at, b.created_at
      `).all(...(pendingOnly ? [now] : [dateAt(start), dateAt(addDays(start, weekly ? 7 : 1))])) as unknown as
        (Omit<ManagedBooking, 'staffCreated' | 'staffCancelled' | 'canCancel' | 'canApprove'> &
          { staffCreated: number; staffCancelled: number })[];
      return rows.map(row => ({ ...row, staffCreated: !!row.staffCreated, staffCancelled: !!row.staffCancelled,
        canCancel: !row.cancelRequestId && row.status === 'CONFIRMED' && row.startsAt > now,
        canApprove: !row.cancelRequestId && row.status === 'PENDING' && row.startsAt > now }));
    });
    routes.post('/bookings/quote', async request => {
      const body = object(request.body);
      const userId = requiredText(body.userId);
      requireUser(userId);
      return booking.quote(userId, selection(body));
    });
    routes.post('/bookings', async request => {
      const body = object(request.body);
      const userId = requiredText(body.userId);
      requireUser(userId);
      return booking.book(userId, selection(body), 'staff:' + requiredText(body.requestKey), {
        staffActor: actor(request), staffVenue: body.type === 'PRIVATE' && body.venue !== undefined ? requiredText(body.venue,100) : undefined, expectedRevision: expectedRevision(body.expectedRevision)
      });
    });
    routes.post('/bookings/:id/cancellation', async (request, reply) => {
      const body = object(request.body);
      if (body.decision !== 'APPROVE' && body.decision !== 'DENY') throw new ApiError(400, 'VALIDATION_ERROR', '请选择审核结果');
      booking.reviewCancellation(requiredText(object(request.params).id), requiredText(body.requestId), body.decision === 'APPROVE', actor(request));
      return reply.code(204).send();
    });
    routes.post('/bookings/:id/approve', async (request, reply) => {
      const venue = object(request.body ?? {}).venue;
      booking.approve(requiredText(object(request.params).id), actor(request), venue === undefined ? undefined : requiredText(venue,100));
      return reply.code(204).send();
    });
    routes.post('/bookings/:id/reject', async (request, reply) => {
      booking.cancel(requiredText(object(request.params).id), actor(request), true);
      return reply.code(204).send();
    });
    routes.delete('/bookings/:id', async (request, reply) => {
      booking.cancel(requiredText(object(request.params).id), actor(request));
      return reply.code(204).send();
    });
  }, { prefix: '/api/admin' });
}
