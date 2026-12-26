import { bookingEvent, bookingFunding, hasPass, summaries, passExists, trainingYear } from './training-hours.ts';
import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Booking, BookingQuote, BookingSelection, Child, Coach, Course, FamilyReservation, SharedCourse, PublicSchedule, Quote, Schedule } from '../../../packages/shared/contracts.js';
import { accessiblePlayerLink, selectedPlayer } from './player-links.ts';
import { coachSurname } from './staff-coaches.ts';
import { sessionRoster } from './class-coaches.ts';
import { audit, transaction } from './database.ts';
import { notifyBooking } from './notification-events.ts';
import { addDays, dateAt, venueDate, weekday } from './time.ts';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const publicClassFields = `
  s.id, s.class_kind AS classKind, s.title, ${sessionRoster.names} AS coachName, s.venue, s.starts_at AS startsAt,
  s.ends_at AS endsAt, t.name AS courseTypeName
`;
const classFields = `
  ${publicClassFields}, s.training_plan AS trainingPlan, s.points, s.capacity,
  (SELECT COUNT(*) FROM bookings b WHERE b.class_id = s.id AND b.status = 'CONFIRMED') AS bookedCount,
  EXISTS (SELECT 1 FROM bookings b WHERE b.class_id = s.id AND b.status = 'CONFIRMED' AND b.player_id = ?) AS mine
`;
export const templateAllowsBooking = `
  NOT EXISTS (
    SELECT 1 FROM template_occurrences o JOIN class_templates t ON t.id = o.template_id
    WHERE o.class_id = s.id AND o.manual_override = 0 AND t.enabled = 0
  )
`;
export const bookingStatus = `
  CASE WHEN b.approval_pending = 0 THEN b.status
       WHEN b.status = 'CANCELLED' THEN 'REJECTED'
       ELSE 'PENDING' END
`;
export const cancellationLeadMs = 24 * 60 * 60 * 1000;

const privateBookingAccess = "(b.type<>'PRIVATE' OR b.booked_by IS NULL OR b.booked_by=?)";
// A retained billing source can differ from the converted class. Keep old clients' source
// labels for ordinary bookings and expose the actual class after a conversion.
export const bookingPrice = `
  CASE WHEN b.status='CONFIRMED' AND EXISTS(SELECT 1 FROM conversion_seats cs WHERE cs.booking_id=b.id)
    THEN (SELECT class_kind FROM class_sessions WHERE id=b.class_id) END AS classKind,
  CASE WHEN b.hour_waived=1 THEN 0 ELSE b.points END AS points,
  CASE WHEN b.hour_waived=1 THEN 0 WHEN b.status='CONFIRMED' THEN b.points ELSE b.refund_points END AS refundPoints`;
const bookingFields = `
  b.id, b.cancel_request_id AS cancelRequestId, b.last_denied_cancel_id AS deniedCancelId, b.type, b.hour_source AS source,b.hour_year AS hourYear, ${passExists('b.player_id', "CAST(strftime('%Y',b.starts_at,'+8 hours') AS INTEGER)")} AS annual, ${bookingStatus} AS status, b.title, COALESCE(b.group_coach_names, c.name) AS coachName, b.venue, ${bookingPrice},
  b.starts_at AS startsAt, b.ends_at AS endsAt
`;

type ClassRow = Omit<Course, 'bookedByMe'> & { mine: number };

type ResolvedQuote = Quote & { coachIds: string[] };

function quoteRevision(quote: ResolvedQuote): string {
  const { title, coachIds, venue, startsAt, endsAt, points, refundPoints } = quote;
  // Keep outstanding single-coach quotes valid across the migration.
  const coaches = coachIds.length === 1 ? coachIds[0] : coachIds;
  return createHash('sha256').update(JSON.stringify([title, coaches, venue, startsAt, endsAt, points, refundPoints,quote.source,quote.hourYear])).digest('hex');
}

export function bookingService(db: DatabaseSync, clock: () => Date) {
  function horizon() {
    const now = clock();
    const today = venueDate(now);
    return { now, today, lastDate: addDays(today, 29) };
  }

  function scheduleWindow(includeWeekStart: boolean) {
    const { today, lastDate } = horizon();
    const from = includeWeekStart ? addDays(today, -((weekday(today) + 6) % 7)) : today;
    return { today, lastDate, from: dateAt(from), until: dateAt(addDays(lastDate, 1)) };
  }

  const availableClass = `s.status = 'PUBLISHED' AND ${sessionRoster.enabled} AND ${templateAllowsBooking}`;
  const classList = (visibility: string) => `
    FROM class_sessions s
    LEFT JOIN course_types t ON t.id = s.course_type_id
    WHERE s.starts_at >= ? AND s.starts_at < ? AND (${visibility})
    ORDER BY s.starts_at, s.id
  `;

  function sharedCourse(id: string) {
    const { today, lastDate } = horizon();
    const row = db.prepare(`SELECT ${publicClassFields}, s.capacity, s.points, s.training_plan AS trainingPlan,
      (SELECT count(*) FROM bookings b WHERE b.class_id=s.id AND b.status='CONFIRMED') AS bookedCount
      FROM class_sessions s LEFT JOIN course_types t ON t.id=s.course_type_id
      WHERE s.id=? AND s.deleted_at IS NULL AND ${availableClass}`).get(id) as SharedCourse | undefined;
    if (!row || venueDate(row.startsAt) > lastDate) return;
    const monday = addDays(today, -((weekday(today) + 6) % 7));
    const currentWeek = row.startsAt >= dateAt(monday) && row.startsAt < dateAt(addDays(monday, 7));
    const { trainingPlan, points, ...course } = row;
    const revision = createHash('sha256').update(JSON.stringify([course.title, course.coachName, course.venue,
      course.startsAt, course.endsAt, course.classKind, course.capacity, points])).digest('hex');
    return { course, trainingPlan, points, currentWeek, revision };
  }

  function publicSchedule(): PublicSchedule {
    const today = venueDate(clock());
    const monday = addDays(today, -((weekday(today) + 6) % 7));
    const lastDate = addDays(monday, 6);
    const courses = db.prepare(`SELECT ${publicClassFields},s.capacity,
      (SELECT count(*) FROM bookings b WHERE b.class_id=s.id AND b.status='CONFIRMED') AS bookedCount ${classList(availableClass)}`).all(dateAt(monday), dateAt(addDays(monday, 7))) as unknown as PublicSchedule['courses'];
    return { today, lastDate, courses };
  }

  function activeCoaches() {
    const coaches = db.prepare('SELECT id, name, introduction, avatar_key AS avatarKey FROM coaches WHERE enabled = 1 ORDER BY display_order,name,id').all() as unknown as Coach[];
    return coaches.map(c => ({...c, surname:coachSurname(c.name)}));
  }

  function scheduleContext() {
    const { today, lastDate } = horizon();
    return { today, lastDate, coaches: activeCoaches() };
  }

  function weekSchedule(user: string, anchor: string, parent?: string): Omit<Schedule,'coaches'> {
    const { today,lastDate } = horizon();
    const date = anchor > lastDate ? lastDate : anchor;
    const monday = addDays(date,-((weekday(date)+6)%7));
    const sunday = addDays(monday,6);
    return { today,lastDate,courses: memberCourses(user,dateAt(monday),dateAt(addDays(sunday < lastDate ? sunday : lastDate,1)),parent,clock().toISOString()) };
  }

  function memberCourses(user: string, from: string, until: string, parent?: string, historyBefore?: string) {
    const visible = historyBefore ? `s.deleted_at IS NULL AND (s.starts_at <= ? OR (${availableClass}))` : availableClass;
    const rows = db.prepare(`SELECT ${classFields}, s.status ${classList(visible)}`)
      .all(user, from, until, ...(historyBefore ? [historyBefore] : [])) as unknown as ClassRow[];
    const reservations = new Map<string,FamilyReservation[]>();
    if (parent && rows.length) {
      const held = db.prepare(`SELECT b.class_id AS classId,b.id,b.player_id AS playerId,c.name AS playerName,
        b.cancel_request_id AS cancelRequestId,b.last_denied_cancel_id AS deniedCancelId FROM active_parent_players l
        JOIN bookings b ON b.player_id=l.player_id JOIN children c ON c.player_id=b.player_id
        WHERE l.parent_id=? AND l.status='APPROVED' AND b.status='CONFIRMED' AND b.class_id IS NOT NULL
        AND b.starts_at>=? AND b.starts_at<? ORDER BY c.name,b.id`).all(parent,from,until) as unknown as (FamilyReservation & {classId:string})[];
      for (const {classId,...row} of held) {
        const group = reservations.get(classId);
        if (group) group.push(row);
        else reservations.set(classId,[row]);
      }
    }
    return rows.map(({mine,...course}) => ({...course,bookedByMe:mine===1,...(parent ? {familyBookings:reservations.get(course.id)||[]} : {})}));
  }
  function schedule(user: string, includeWeekStart = false): Schedule {
    const { today, lastDate, from, until } = scheduleWindow(includeWeekStart);
    return { today, lastDate, courses: memberCourses(user,from,until), coaches: activeCoaches() };
  }

  function child(user: string): Child | null {
    const row = db.prepare('SELECT name, birth_month AS birthMonth, gender, jersey_number AS number FROM children WHERE player_id = ?')
      .get(user) as (Child & { number: string | null }) | undefined;
    if (!row) return null;
    const { number, ...profile } = row;
    return number ? { ...profile, jerseyNumber: number } : profile;
  }

  function requireEligible(user: string) {
    const row = db.prepare('SELECT status FROM active_registrations WHERE player_id = ?').get(user);
    if (!row) throw new ApiError(409, 'CHILD_PROFILE_REQUIRED', '预约前请先注册队员');
    if (row.status !== 'APPROVED') throw new ApiError(409, 'REGISTRATION_REQUIRED',
      row.status === 'RETURNED' ? '请先补充注册资料' : '队员注册正在审核');
  }

  function wallets(parent: string) {
    // The account page needs balances for this family, but none of the individual ledger rows.
    const now=clock().toISOString(), year=trainingYear(now);
    const rows=db.prepare(`SELECT c.player_id AS id,c.name,c.jersey_number AS jerseyNumber FROM active_parent_players l
      JOIN children c USING(player_id) WHERE parent_id=? AND ${accessiblePlayerLink} ORDER BY c.name,c.player_id`).all(parent);
    const balances=summaries(db,rows.map(row=>String(row.id)),year,now);
    return rows.map(row=>({...row,hours:balances.get(String(row.id))}));
  }

  function canBookAt(startsAt: string, date: string): void {
    const { now, today, lastDate } = horizon();
    if (date < today || date > lastDate || startsAt <= now.toISOString()) {
      throw new ApiError(409, 'OUTSIDE_BOOKING_WINDOW', '请选择未来 30 天内尚未开始的课程');
    }
  }

  function checkPlayerTime(player: string, start: string, end: string) {
    const overlap = db.prepare(`SELECT 1 FROM bookings WHERE player_id=? AND status='CONFIRMED'
      AND starts_at < ? AND ends_at > ?`).get(player,end,start);
    if (overlap) throw new ApiError(409,'SCHEDULE_CONFLICT','该队员在这个时段已有预约，请选择其他时间');
  }

  function resolve(user: string, selection: BookingSelection): ResolvedQuote {
    if (selection.type === 'GROUP') {
      const course = db.prepare(`
        SELECT ${classFields}, ${sessionRoster.ids} AS coachIds,
          s.points AS refundPoints
        FROM class_sessions s
        LEFT JOIN course_types t ON t.id = s.course_type_id
        WHERE s.id = ? AND s.status = 'PUBLISHED' AND ${sessionRoster.enabled} AND ${templateAllowsBooking}
      `).get(user, selection.classSessionId) as unknown as (ClassRow & { coachIds: string; refundPoints: number }) | undefined;
      if (!course) throw new ApiError(404, 'NOT_FOUND', '课程已停开或不存在');
      canBookAt(course.startsAt, venueDate(course.startsAt));
      if (course.mine) throw new ApiError(409, 'ALREADY_BOOKED', '您已预约');
      checkPlayerTime(user,course.startsAt,course.endsAt);
      if (course.bookedCount >= course.capacity) throw new ApiError(409, 'FULL', '该课程已满员');
      const { title, coachName, venue, startsAt, endsAt, points, refundPoints } = course;
      const funding=bookingFunding(db,user,course.classKind!,startsAt,clock().toISOString());
      return { ...funding,title, coachName, coachIds: JSON.parse(course.coachIds), venue, startsAt, endsAt, points, refundPoints };
    }

    throw new ApiError(410,'PRIVATE_RETIRED','私教预约已下线，请查看课程表');
  }

  function quote(user: string, selection: BookingSelection): BookingQuote {
    requireEligible(user);
    const details = resolve(user, selection);
    const {title,coachName,venue,startsAt,endsAt,points,refundPoints,source,hourYear,availableMinutes}=details;
    const result={title,coachName,venue,startsAt,endsAt,points,refundPoints,source,hourYear,availableMinutes};
    return {...result,annual:hasPass(db,user,trainingYear(details.startsAt)),revision:quoteRevision(details)};
  }

  function bookings(user: string, limit = -1, parent?: string): Booking[] {
    return db.prepare(`
      SELECT ${bookingFields} FROM bookings b JOIN coaches c ON c.id = b.coach_id
      WHERE b.hour_source IS NOT NULL AND b.player_id = ? ${parent ? 'AND ' + privateBookingAccess : ''} ORDER BY b.starts_at DESC, b.created_at DESC, b.id DESC LIMIT ?
    `).all(user,...(parent ? [parent] : []),limit) as unknown as Booking[];
  }

  function bookingPage(owner: string, period: 'upcoming' | 'history', after?: string, family = false, parent?: string) {
    const upcoming = period === 'upcoming';
    const order = upcoming ? 'ASC' : 'DESC';
    const comparison = upcoming ? '>' : '<';
    const playerScope = family ? `b.player_id IN (SELECT player_id FROM active_parent_players WHERE parent_id=? AND ${accessiblePlayerLink})` : 'b.player_id=?';
    const scope = 'b.hour_source IS NOT NULL AND '+ playerScope + (parent ? ' AND ' + privateBookingAccess : '');
    const access = parent ? [owner,parent] : [owner];
    const cursor = after && db.prepare('SELECT b.starts_at FROM bookings b WHERE b.id=? AND ' + scope).get(after,...access);
    if (after && !cursor) throw new ApiError(400, 'INVALID_CURSOR', '预约列表已更新，请刷新');
    const limit = 25;
    const rows = db.prepare(`SELECT ${bookingFields}${family ? ',child.name AS playerName' : ''}
      FROM bookings b JOIN coaches c ON c.id=b.coach_id
      ${family ? 'JOIN children child ON child.player_id=b.player_id' : ''}
      WHERE ${scope} AND ${upcoming ? '' : 'NOT'} (b.status='CONFIRMED' AND b.starts_at>?)
      ${cursor ? 'AND (b.starts_at,b.id) ' + comparison + ' (?,?)' : ''}
      ORDER BY b.starts_at ${order}, b.id ${order} LIMIT ?`)
      .all(...access,clock().toISOString(), ...(cursor ? [cursor.starts_at, after!] : []), limit+1) as unknown as Booking[];
    const more = rows.length > limit;
    if (more) rows.pop();
    return { rows, next: more ? rows.at(-1)!.id : null };
  }

  function book(user: string, selection: BookingSelection, requestKey: string,
    { staffActor, expectedRevision, parentId, staffVenue }: { staffVenue?: string; parentId?: string; staffActor?: string; expectedRevision?: string } = {}
  ): Booking {
    return transaction(db, () => {
      if (parentId && user) selectedPlayer(db,parentId,user);
      const payload = JSON.stringify(staffVenue ? {...selection,venue:staffVenue} : selection);
      const previous = db.prepare(`
        SELECT ${bookingFields}, b.request_payload AS payload
        FROM bookings b JOIN coaches c ON c.id = b.coach_id WHERE b.player_id = ? AND b.request_key = ?
      `).get(user, requestKey) as unknown as (Booking & { payload: string }) | undefined;
      if (previous) {
        const { payload: previousPayload, ...booking } = previous;
        if (previousPayload !== payload) throw new ApiError(409, 'REQUEST_KEY_REUSED', '预约请求与原请求不一致');
        return booking;
      }

      requireEligible(user);
      const quote = resolve(user, selection);
      if (expectedRevision && expectedRevision !== quoteRevision(quote)) {
        throw new ApiError(409, 'QUOTE_CHANGED', '预约信息有变，请重新确认预约');
      }
      const { coachIds, ...details } = quote;
      const id = randomUUID();
      const createdAt = clock().toISOString();
      if(details.availableMinutes!=null && details.availableMinutes<details.points)
        throw new ApiError(409,'INSUFFICIENT_HOURS','该队员本节课程的可预约课时不足');
      const pending = staffActor === undefined;
      if (selection.type === 'PRIVATE') details.venue = pending ? '场地待确认' : staffVenue ?? details.venue;
      db.prepare(`
        INSERT INTO bookings
          (id, player_id, type, class_id, coach_id, title, venue, starts_at, ends_at, points, refund_points,
           request_key, request_payload, created_at, approval_pending, group_coach_names, booked_by,hour_source,hour_year)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, user, selection.type, selection.type === 'GROUP' ? selection.classSessionId : null, coachIds[0],
        details.title, details.venue, details.startsAt, details.endsAt, details.points, details.refundPoints, requestKey, payload, createdAt, Number(pending),
        selection.type === 'GROUP' ? details.coachName : null, parentId ?? null,details.source!,details.hourYear!);
      bookingEvent(db,id,'HOLD',0,createdAt,staffActor ?? parentId ?? null);
      if (staffActor !== undefined) {
        audit(db, staffActor, 'BOOKING_CREATED', id, createdAt);
      }
      notifyBooking(db, id, pending ? 'BOOKING_SUBMITTED' : 'BOOKING_CONFIRMED', createdAt);
      return { ...details, id, type: selection.type, status: pending ? 'PENDING' : 'CONFIRMED' };
    });
  }

  function approve(id: string, operator: string, venue?: string): void {
    transaction(db, () => {
      const row = db.prepare('SELECT player_id, type, venue, approval_pending, cancel_request_id, status, starts_at, points, title FROM bookings WHERE id = ?').get(id);
      if (!row) throw new ApiError(404, 'NOT_FOUND', '未找到该预约');
      if (row.status === 'CANCELLED') throw new ApiError(409, 'ALREADY_CANCELLED', '该预约已取消或拒绝');
      if (row.cancel_request_id) throw new ApiError(409, 'CANCEL_REVIEW_PENDING', '请先审核取消申请');
      if (!row.approval_pending) return;
      const now = clock().toISOString();
      if (String(row.starts_at) <= now) throw new ApiError(409, 'TOO_LATE', '课程已开始，无法确认预约');
      db.prepare('UPDATE bookings SET approval_pending = 0, venue = ? WHERE id = ?').run(row.type === 'PRIVATE' && venue ? venue : row.venue,id);
      audit(db, operator, 'BOOKING_APPROVED', id, now);
      notifyBooking(db, id, 'BOOKING_CONFIRMED', now);
    });
  }

  function requestCancellation(id: string, parent: string, previousDecision: string | null) {
    transaction(db, () => {
      const row = db.prepare(`SELECT b.* FROM bookings b WHERE b.id=? AND b.hour_source IS NOT NULL
        AND b.player_id IN (SELECT player_id FROM active_parent_players WHERE parent_id=? AND status='APPROVED')`).get(id, parent);
      if (!row) throw new ApiError(404, 'NOT_FOUND', '未找到该预约');
      if (row.status === 'CANCELLED' || row.cancel_request_id) return;
      if (row.last_denied_cancel_id !== previousDecision) throw new ApiError(409, 'ALREADY_PROCESSED', '申请已处理，请刷新预约');
      const now = clock();
      if (Date.parse(String(row.starts_at)) - now.getTime() < cancellationLeadMs)
        throw new ApiError(409, 'CANCEL_NOT_ALLOWED', '距开课不足 24 小时，请联系俱乐部管理员');
      db.prepare('UPDATE bookings SET cancel_request_id=? WHERE id=?').run(randomUUID(), id);
      audit(db, parent, 'CANCELLATION_REQUESTED', id, now.toISOString());
    });
  }

  function cancelBooking(id: string, operator: string, now: string, rejectBooking: boolean, override: boolean) {
    const booking = db.prepare('SELECT status, approval_pending, cancel_request_id, starts_at, points,hour_source,hour_settled FROM bookings WHERE id=?').get(id);
    if (!booking) throw new ApiError(404, 'NOT_FOUND', '未找到该预约');
    if (booking.status === 'CANCELLED') return;
    if (rejectBooking && (!booking.approval_pending || booking.cancel_request_id))
      throw new ApiError(409, 'ALREADY_PROCESSED', '预约状态已变化，请刷新后核对');
    if (!override && String(booking.starts_at) <= now)
      throw new ApiError(409, 'CANCEL_NOT_ALLOWED', '课程已开始');
    db.prepare(`UPDATE bookings SET status='CANCELLED', approval_pending=?, cancelled_at=?, refund_points=points,
      cancel_request_id=NULL WHERE id=?`).run(Number(rejectBooking), now, id);
    if (booking.hour_source && !booking.hour_settled) bookingEvent(db, id, 'RELEASE', 0, now, operator);
    const action = rejectBooking ? 'BOOKING_REJECTED' : 'BOOKING_CANCELLED';
    audit(db, operator, action, id, now);
    notifyBooking(db, id, action, now);
  }

  function reviewCancellation(id: string, requestId: string, approve: boolean, operator: string) {
    transaction(db, () => {
      const row = db.prepare('SELECT cancel_request_id,last_denied_cancel_id,status FROM bookings WHERE id=?').get(id);
      if (!row) throw new ApiError(404, 'NOT_FOUND', '未找到该预约');
      if (row.cancel_request_id !== requestId) {
        if ((approve && row.status === 'CANCELLED') || (!approve && row.last_denied_cancel_id === requestId)) return;
        throw new ApiError(409, 'ALREADY_PROCESSED', '取消申请已变化，请刷新后核对');
      }
      const now = clock().toISOString();
      if (approve) cancelBooking(id, operator, now, false, true);
      else {
        db.prepare('UPDATE bookings SET last_denied_cancel_id=cancel_request_id,cancel_request_id=NULL WHERE id=?').run(id);
        audit(db, operator, 'CANCELLATION_DENIED', id, now);
      }
    });
  }

  function cancel(id: string, operator: string, pendingOnly = false) {
    transaction(db, () => cancelBooking(id, operator, clock().toISOString(), pendingOnly, false));
  }

  function releaseForClosure(classId:string,expectedCount:number|undefined,actor:string,now:string) {
    const bookings=db.prepare("SELECT id FROM bookings WHERE class_id=? AND status='CONFIRMED'").all(classId);
    if(expectedCount===undefined && bookings.length)throw new ApiError(409,'CLASS_HAS_BOOKINGS','请核对受影响的预约后确认停开。');
    if(expectedCount!==undefined && bookings.length!==expectedCount)throw new ApiError(409,'SCHEDULE_CHANGED','预约人数已变化，请重新核对。');
    for(const booking of bookings)cancelBooking(String(booking.id),actor,now,false,true);
  }

  function deleteLesson(type: 'PRIVATE' | 'GROUP', id: string, operator: string, startsAt: string, count: number) {
    transaction(db, () => {
      const now = clock().toISOString();
      const lesson = type === 'GROUP'
        ? db.prepare('SELECT starts_at, deleted_at AS deleted FROM class_sessions WHERE id = ?').get(id)
        : db.prepare("SELECT starts_at, cancelled_at AS deleted FROM bookings WHERE id = ? AND type = 'PRIVATE' AND approval_pending = 0").get(id);
      if (!lesson) throw new ApiError(404, 'NOT_FOUND', '未找到该课程');
      if (lesson.deleted) return;
      if (String(lesson.starts_at) <= now) throw new ApiError(409, 'LESSON_STARTED', '课程已经开始，无法删除');
      const bookings = type === 'GROUP'
        ? db.prepare("SELECT id FROM bookings WHERE class_id = ? AND status = 'CONFIRMED'").all(id) : [{ id }];
      if (lesson.starts_at !== startsAt || bookings.length !== count) {
        throw new ApiError(409, 'SCHEDULE_CHANGED', '课程时间或预约人数已变动，请刷新日程后重新确认');
      }
      for (const row of bookings) cancelBooking(String(row.id), operator, now, false, true);
      if (type === 'GROUP') {
        db.prepare("UPDATE class_sessions SET status = 'CLOSED', deleted_at = ? WHERE id = ?").run(now, id);
        db.prepare('UPDATE template_occurrences SET manual_override = 1 WHERE class_id = ?').run(id);
      }
      audit(db, operator, 'LESSON_DELETED', id, now);
    });
  }

  return { sharedCourse, requestCancellation, reviewCancellation, publicSchedule, activeCoaches, weekSchedule, schedule, scheduleContext, child, wallets, quote, bookings, bookingPage, book, approve, cancel, releaseForClosure, deleteLesson };
}
