import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ClassDraft, ClassPlan, ClassStatus, ManagedClass, ManagedLesson, ManagedTemplate } from '../../../packages/shared/contracts.js';
import { ApiError, templateAllowsBooking } from './booking.ts';
import { assignedCoaches, saveExtras, sessionRoster, templateRoster } from './class-coaches.ts';
import { audit, transaction } from './database.ts';
import { addDays, dateAt, minuteOfDay, venueDate, weekday } from './time.ts';

type StoredOccurrence = Omit<ManagedClass, 'date' | 'startMinute' | 'duration' | 'attendees' | 'bookable' | 'coachIds'> & { bookable: number; coachIds: string };

export function staffSchedule(db: DatabaseSync, clock: () => Date,releaseForClosure:(classId:string,expectedCount:number|undefined,actor:string,now:string)=>void) {
  function requireCoach(coachId: string, active = false) {
    const coach = db.prepare('SELECT enabled FROM coaches WHERE id = ?').get(coachId);
    if (!coach) {
      throw new ApiError(404, 'NOT_FOUND', '未找到该教练');
    }
    if (active && !coach.enabled) throw new ApiError(409, 'COACH_DISABLED', '请先启用该教练');
  }

  function validateCourseCapacity(courseTypeId: string | null, capacity: number, coachCount: number, originalTypeId: string | null = null) {
    if (!courseTypeId) return;
    const type = db.prepare("SELECT max_students FROM course_types WHERE id = ? AND (status = 'ACTIVE' OR id = ?)").get(courseTypeId, originalTypeId);
    if (!type) throw new ApiError(404, 'NOT_FOUND', '未找到该课程类型');
    if (capacity > Number(type.max_students) * coachCount) {
      throw new ApiError(400, 'COURSE_TYPE_CAPACITY', '班次容量不能超过所选教练合计可带人数');
    }
  }

  function conflict(coachId: string, startsAt: string, endsAt: string, exclude = ''): boolean {
    return !!db.prepare(`
      SELECT 1 FROM class_coach_assignments a JOIN class_sessions s ON s.id = a.class_id
      WHERE a.coach_id = ? AND s.status = 'PUBLISHED' AND s.starts_at < ? AND s.ends_at > ? AND s.id <> ?
      LIMIT 1
    `).get(coachId, endsAt, startsAt, exclude);
  }

  function list(firstDate: string, days = 1): ManagedClass[] {
    const rows = db.prepare(`
      SELECT s.id, s.coach_id AS coachId, ${sessionRoster.ids} AS coachIds, ${sessionRoster.names} AS coachName, s.title, s.training_plan AS trainingPlan, s.venue,
        s.starts_at AS startsAt, s.ends_at AS endsAt, s.points, s.class_kind AS classKind, s.capacity, s.status,
        s.course_type_id AS courseTypeId, t.name AS courseTypeName, t.max_students AS courseTypeMaxStudents,
        (s.status = 'PUBLISHED' AND ${sessionRoster.enabled} AND ${templateAllowsBooking}) AS bookable,
        (SELECT COUNT(*) FROM bookings b WHERE b.class_id = s.id AND b.status = 'CONFIRMED') AS bookedCount
      FROM class_sessions s
      LEFT JOIN course_types t ON t.id = s.course_type_id
      WHERE s.deleted_at IS NULL AND s.starts_at >= ? AND s.starts_at < ?
      ORDER BY s.starts_at, s.title
    `).all(dateAt(firstDate), dateAt(addDays(firstDate, days))) as unknown as StoredOccurrence[];
    const attendees = db.prepare(`
      SELECT b.player_id AS userId, c.name AS childName, EXISTS(SELECT 1 FROM annual_passes p WHERE p.player_id=b.player_id AND p.year=CAST(strftime('%Y',b.starts_at,'+8 hours') AS INTEGER)) AS annual FROM bookings b
      JOIN children c ON c.player_id = b.player_id WHERE b.class_id = ? AND b.status = 'CONFIRMED' AND b.approval_pending = 0
      ORDER BY b.created_at
    `);
    return rows.map(row => {
      const date = venueDate(row.startsAt);
      const startMinute = minuteOfDay(row.startsAt, date);
      return { ...row, coachIds: JSON.parse(row.coachIds), date, startMinute, duration: minuteOfDay(row.endsAt, date) - startMinute, bookable: !!row.bookable,
        attendees: attendees.all(row.id) as unknown as ManagedClass['attendees'] };
    });
  }

  function lessons(firstDate: string, days: number): ManagedLesson[] {
    const groups = list(firstDate, days).map(row => ({ ...row, type: 'GROUP' as const }));
    return groups;
  }

  function requireFuture(startsAt: string, now: string) {
    if (startsAt <= now || venueDate(startsAt) > addDays(venueDate(now), 29)) {
      throw new ApiError(409, 'OUTSIDE_BOOKING_WINDOW', '请选择未来 30 天内尚未开始的时间');
    }
  }

  function insertClass(draft: ClassDraft, startsAt: string, endsAt: string): string {
    const id = randomUUID();
    db.prepare(`
      INSERT INTO class_sessions (id, coach_id, title, venue, starts_at, ends_at, points, capacity, course_type_id, training_plan,class_kind)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, draft.coachId, draft.title, draft.venue, startsAt, endsAt, draft.points, draft.capacity, draft.courseTypeId ?? null, draft.trainingPlan ?? '',draft.classKind!);
    saveExtras(db, 'class', id, assignedCoaches(draft));
    return id;
  }

  function materialize(id: string, plan: ClassPlan, now: string, strict: boolean) {
    const hasOccurrence = db.prepare('SELECT 1 FROM template_occurrences WHERE template_id = ? AND starts_at = ?');
    const link = db.prepare('INSERT INTO template_occurrences (template_id, starts_at, class_id) VALUES (?, ?, ?)');
    const today = venueDate(now);
    const coachIds = assignedCoaches(plan);
    const created: { id: string; startsAt: string }[] = [];
    for (let offset = 0; offset < 30; offset++) {
      const date = addDays(today, offset);
      if (date < plan.date || !plan.weekdays.includes(weekday(date))) continue;
      for (const minute of plan.startMinutes) {
        const startsAt = dateAt(date, minute);
        if (startsAt <= now || hasOccurrence.get(id, startsAt)) continue;
        const endsAt = dateAt(date, minute + plan.duration);
        if (coachIds.some(id => conflict(id, startsAt, endsAt))) {
          if (!strict) continue;
          throw new ApiError(409, 'SCHEDULE_CONFLICT', date + ' 有教练时间冲突，周期排课未保存');
        }
        const classId = insertClass(plan, startsAt, endsAt);
        link.run(id, startsAt, classId);
        created.push({ id: classId, startsAt });
      }
    }
    return created;
  }

  function add(plan: ClassPlan, actor: string, now: string) {
    const coachIds = assignedCoaches(plan);
    for (const id of coachIds) requireCoach(id, true);
    validateCourseCapacity(plan.courseTypeId ?? null, plan.capacity, coachIds.length);
    if (!plan.weekdays.length) {
      const startsAt = dateAt(plan.date, plan.startMinute);
      requireFuture(startsAt, now);
      const endsAt = dateAt(plan.date, plan.startMinute + plan.duration);
      if (coachIds.some(id => conflict(id, startsAt, endsAt))) throw new ApiError(409, 'SCHEDULE_CONFLICT', '该教练在此时段已有课程');
      const id = insertClass(plan, startsAt, endsAt);
      audit(db, actor, 'CLASS_CREATED', id, now);
      return { count: 1, created: [{ id, startsAt }] };
    }

    const today = venueDate(now);
    if (plan.date < today || plan.date > addDays(today, 29)) {
      throw new ApiError(409, 'OUTSIDE_BOOKING_WINDOW', '请选择未来 30 天内的起始日期');
    }
    const id = randomUUID();
    db.prepare(`
      INSERT INTO class_templates (id, coach_id, title, venue, first_date, weekdays, start_minutes,
        duration, capacity, points, course_type_id, training_plan,class_kind)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, plan.coachId, plan.title, plan.venue, plan.date, JSON.stringify(plan.weekdays),
      JSON.stringify(plan.startMinutes), plan.duration, plan.capacity, plan.points, plan.courseTypeId ?? null, plan.trainingPlan ?? '',plan.classKind!);
    saveExtras(db, 'template', id, coachIds);
    const created = materialize(id, plan, now, true);
    const count = created.length;
    if (!count) throw new ApiError(400, 'VALIDATION_ERROR', '未来 30 天内没有符合重复规则的开课日期');
    audit(db, actor, 'TEMPLATE_CREATED', id, now);
    return { count, created };
  }

  function templates(activeOnly = false): ManagedTemplate[] {
    const plans = db.prepare(`
      SELECT t.id, t.coach_id AS coachId, ${templateRoster.ids} AS coachIds, ${templateRoster.names} AS coachName, t.title, t.training_plan AS trainingPlan, t.venue, t.first_date AS date, t.enabled,
        t.weekdays, t.start_minutes AS startMinutes, t.duration, t.capacity, t.points,t.class_kind AS classKind, t.course_type_id AS courseTypeId,
        ct.name AS courseTypeName, ct.max_students AS courseTypeMaxStudents
      FROM class_templates t LEFT JOIN course_types ct ON ct.id = t.course_type_id
      WHERE t.class_kind IS NOT NULL AND (? = 0 OR (t.enabled = 1 AND ${templateRoster.enabled})) ORDER BY t.enabled DESC, t.rowid
    `).all(Number(activeOnly)) as unknown as
      (Omit<ManagedTemplate, 'weekdays' | 'startMinutes' | 'enabled' | 'startMinute' | 'coachIds'> &
      { coachIds: string; weekdays: string; startMinutes: string; enabled: number })[];
    return plans.map(plan => {
      const startMinutes = JSON.parse(plan.startMinutes) as number[];
      return { ...plan, coachIds: JSON.parse(plan.coachIds), startMinutes, startMinute: startMinutes[0], weekdays: JSON.parse(plan.weekdays), enabled: !!plan.enabled };
    });
  }

  function reviseTemplate(id: string, plan: ClassPlan, enabled: boolean, actor: string, now: string) {
    const current = db.prepare(`
      SELECT t.points,t.duration,t.course_type_id AS courseTypeId, t.training_plan AS trainingPlan, ${templateRoster.ids} AS coachIds
      FROM class_templates t WHERE t.id = ? AND t.class_kind IS NOT NULL
    `).get(id);
    if (!current) {
      throw new ApiError(404, 'NOT_FOUND', '未找到该排课模板');
    }
    const coachIds = assignedCoaches(plan, JSON.parse(String(current.coachIds)));
    for (const coachId of coachIds) requireCoach(coachId, enabled);
    validateCourseCapacity(plan.courseTypeId ?? null, plan.capacity, coachIds.length, current.courseTypeId as string | null);
    if (!plan.weekdays.length || plan.date > addDays(venueDate(now), 29)) {
      throw new ApiError(400, 'VALIDATION_ERROR', '请填写有效的周期及起始日期');
    }
    if (plan.chargeMinutes === undefined && current.duration === plan.duration) plan = {...plan, points:Number(current.points)};
    const trainingPlan = plan.trainingPlan ?? String(current.trainingPlan);
    const replaced = db.prepare(`
      DELETE FROM template_occurrences WHERE template_id = ? AND manual_override = 0 AND class_id IN (
        SELECT s.id FROM class_sessions s WHERE s.starts_at > ? AND s.status = 'PUBLISHED'
          AND NOT EXISTS (SELECT 1 FROM bookings b WHERE b.class_id = s.id AND b.status = 'CONFIRMED')
      ) RETURNING class_id
    `).all(id, now);
    const remove = db.prepare('DELETE FROM class_sessions WHERE id = ? AND NOT EXISTS (SELECT 1 FROM bookings WHERE class_id = ?)');
    const close = db.prepare("UPDATE class_sessions SET status = 'CLOSED' WHERE id = ?");
    for (const row of replaced) {
      if (!remove.run(row.class_id, row.class_id).changes) close.run(row.class_id);
    }
    db.prepare(`
      UPDATE class_templates SET coach_id = ?, title = ?, venue = ?, first_date = ?, weekdays = ?, start_minutes = ?,
        duration = ?, capacity = ?, points = ?, course_type_id = ?, training_plan = ?, class_kind=?, enabled = ? WHERE id = ?
    `).run(plan.coachId, plan.title, plan.venue, plan.date, JSON.stringify(plan.weekdays), JSON.stringify(plan.startMinutes),
      plan.duration, plan.capacity, plan.points, plan.courseTypeId ?? null, trainingPlan, plan.classKind!, Number(enabled), id);
    saveExtras(db, 'template', id, coachIds);
    const count = enabled ? materialize(id, { ...plan, coachIds, trainingPlan }, now, true).length : 0;
    audit(db, actor, enabled ? 'TEMPLATE_UPDATED' : 'TEMPLATE_PAUSED', id, now);
    return { count };
  }

  function roll(now: Date) {
    transaction(db, () => {
      for (const plan of templates(true)) materialize(plan.id, plan, now.toISOString(), false);
    });
  }

  function update(id: string, draft: ClassDraft, status: ClassStatus, actor: string,expectedCount?:number) {
    transaction(db, () => {
      const now = clock().toISOString();
      const current = db.prepare(`
        SELECT s.*, ${sessionRoster.ids} AS coachIds, (SELECT COUNT(*) FROM bookings b WHERE b.class_id = s.id AND b.status = 'CONFIRMED') AS booked
        FROM class_sessions s WHERE s.id = ? AND s.deleted_at IS NULL
      `).get(id);
      if (!current) throw new ApiError(404, 'NOT_FOUND', '未找到该班次');
      requireFuture(String(current.starts_at), now);
      const coachIds = assignedCoaches(draft, JSON.parse(String(current.coachIds)));
      for (const coachId of coachIds) requireCoach(coachId, status === 'PUBLISHED');
      const startsAt = dateAt(draft.date, draft.startMinute);
      const endsAt = dateAt(draft.date, draft.startMinute + draft.duration);
      requireFuture(startsAt, now);
      if (Number(current.booked) > draft.capacity) {
        throw new ApiError(409, 'CAPACITY_BELOW_BOOKINGS', '容量不能低于已预约人数');
      }
      const originalDuration = (Date.parse(String(current.ends_at))-Date.parse(String(current.starts_at)))/60000;
      if (draft.chargeMinutes === undefined && draft.duration === originalDuration) draft = {...draft, points:Number(current.points)};
      if (current.booked && current.class_kind !== draft.classKind)
        throw new ApiError(409,'BOOKED_TERMS','已有预约，请在排课管理中使用「转换课型」');
      // A player may still be billed to the original annual entitlement after a transfer.
      const crossesYear = venueDate(String(current.starts_at)).slice(0,4) !== draft.date.slice(0,4);
      if (current.booked && (Number(current.points) !== draft.points || originalDuration !== draft.duration ||
        (crossesYear && (current.class_kind==='LARGE' || db.prepare(
          "SELECT 1 FROM bookings WHERE class_id=? AND status='CONFIRMED' AND hour_source IN ('PASS','LARGE')"
        ).get(id)))))
        throw new ApiError(409,'BOOKED_TERMS','已有预约，变更课时费用、时长或计费年度请先取消原班次并重新排课');
      const existingTypeId = current.course_type_id as string | null;
      const courseTypeId = draft.courseTypeId === undefined ? existingTypeId : draft.courseTypeId;
      validateCourseCapacity(courseTypeId, draft.capacity, coachIds.length, existingTypeId);
      if(status==='CLOSED' && current.status!=='CLOSED')releaseForClosure(id,expectedCount,actor,now);
      if (current.booked && (startsAt !== current.starts_at || endsAt !== current.ends_at)) {
        const overlap = db.prepare(`
          SELECT 1 FROM bookings attendee JOIN bookings other ON other.player_id = attendee.player_id
          WHERE attendee.class_id = ? AND attendee.status = 'CONFIRMED' AND other.status = 'CONFIRMED'
            AND other.id <> attendee.id AND other.starts_at < ? AND other.ends_at > ?
          LIMIT 1
        `).get(id, endsAt, startsAt);
        if (overlap) throw new ApiError(409, 'SCHEDULE_CONFLICT', '有已报名队员在新时段另有预约，请调整开课时间');
      }
      if (status === 'PUBLISHED' && coachIds.some(coachId => conflict(coachId, startsAt, endsAt, id))) {
        throw new ApiError(409, 'SCHEDULE_CONFLICT', '该教练在此时段已有课程');
      }
      db.prepare(`
        UPDATE class_sessions SET coach_id = ?, title = ?, venue = ?, starts_at = ?, ends_at = ?,
          points = ?, capacity = ?, status = ?, course_type_id = ?, training_plan = ?,class_kind=? WHERE id = ?
      `).run(draft.coachId, draft.title, draft.venue, startsAt, endsAt, draft.points, draft.capacity, status, courseTypeId, draft.trainingPlan ?? current.training_plan,draft.classKind!, id);
      saveExtras(db, 'class', id, coachIds);
      if (current.booked) {
        // Active bookings, including pending approvals, follow the class and keep their original financial terms.
        db.prepare(`
          UPDATE bookings SET coach_id = ?, group_coach_names = (SELECT ${sessionRoster.names} FROM class_sessions s WHERE s.id = ? AND s.deleted_at IS NULL),
            title = ?, venue = ?, starts_at = ?, ends_at = ? WHERE class_id = ? AND status = 'CONFIRMED'
        `).run(draft.coachId, id, draft.title, draft.venue, startsAt, endsAt, id);
      }
      db.prepare('UPDATE template_occurrences SET manual_override = 1 WHERE class_id = ?').run(id);
      audit(db, actor, 'CLASS_UPDATED', id, now);
    });
  }

  return {list,lessons,add,update,templates,reviseTemplate,roll};
}
