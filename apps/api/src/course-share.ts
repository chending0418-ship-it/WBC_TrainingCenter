import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance } from 'fastify';
import type { CourseCard, CourseLanding } from '../../../packages/shared/contracts.js';
import { ApiError, type bookingService } from './booking.ts';
import { object, requiredText } from './input.ts';
import type { WechatLoginConfig } from './wechat-login.ts';
import type { MessageClient } from './wechat-message-client.ts';
import type { wechatAuth } from './wechat-auth.ts';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
// The same 32 URL-safe characters fit both a normal card and a WeChat code's scene.
const opaque = () => randomBytes(24).toString('base64url');
const invalid = () => new ApiError(403, 'INVALID_CARD', '课程分享已失效，请查看课表或联系俱乐部管理员');
const unavailable = () => new ApiError(503, 'SHARING_UNAVAILABLE', '暂时无法准备课程卡片，请稍后重试');

export function registerCourseShares(app: FastifyInstance, db: DatabaseSync, clock: () => Date,
  service: ReturnType<typeof bookingService>, wechat: WechatLoginConfig,
  authorize: ReturnType<typeof wechatAuth>['authorize'], client?: MessageClient) {
  function lookup(key: string) {
    const card = db.prepare(`SELECT s.class_id AS classId, s.sender, s.revision
      FROM course_shares s JOIN wechat_accounts a ON a.user_id=s.sender
      WHERE s.token_hash=? AND s.expires_at>? AND a.is_admin=1 AND a.app_id=?`).get(hash(key), clock().getTime(), wechat.appId);
    if (!card) throw invalid();
    return card;
  }
  function eligible(id: string) {
    const row = service.sharedCourse(id);
    if (!row || row.course.startsAt <= clock().toISOString() || row.course.bookedCount >= row.course.capacity)
      throw new ApiError(409, 'CLASS_NOT_SHAREABLE', '班次已满员、已开课或不可预约，请查看最新排课');
    return row;
  }

  // Only a live mini-program ADMIN can originate a share. Old senders still need an activity ID.
  app.post('/api/admin/course-share', async (request, reply): Promise<CourseCard> => {
    reply.header('Cache-Control', 'no-store');
    const sender = () => authorize(request.headers.authorization, 'ADMIN').subject;
    const userId = sender();
    const body = object(request.body);
    const id = requiredText(body.id);
    let activityId: string | undefined;
    if (body.mode !== 'standard') {
      eligible(id);
      const account = db.prepare('SELECT open_id FROM wechat_accounts WHERE user_id=? AND app_id=?').get(userId, wechat.appId);
      if (!client?.createActivity || !account) throw unavailable();
      activityId = await client.createActivity(String(account.open_id)).catch(() => { throw unavailable(); });
      if (sender() !== userId) throw invalid();
    }
    const { course, revision, currentWeek } = eligible(id);
    const key = opaque();
    const now = clock().getTime();
    db.prepare('DELETE FROM course_shares WHERE expires_at<=?').run(now);
    // Schema 29 requires a unique activity_hash even for ordinary cards.
    db.prepare('INSERT INTO course_shares(token_hash,activity_hash,class_id,sender,revision,expires_at) VALUES(?,?,?,?,?,?)')
      .run(hash(key), hash(activityId ?? 'standard:' + key), id, userId, revision, now + 120 * 86400000);
    return { key, activityId, currentWeek, course };
  });

  app.post('/api/admin/course-share/code', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const body = object(request.body);
    const key = requiredText(body.key, 32);
    const version = body.version;
    if (version !== 'trial' && version !== 'release' && version !== 'develop')
      throw new ApiError(400, 'VALIDATION_ERROR', '小程序版本有误');
    function check() {
      const sender = authorize(request.headers.authorization, 'ADMIN').subject;
      const card = lookup(key);
      if (card.sender !== sender) throw invalid();
      return eligible(String(card.classId));
    }
    check();
    const image = await client?.courseCode?.(key, version).catch(() => undefined);
    if (!image) throw new ApiError(503, 'CODE_UNAVAILABLE', '小程序码生成失败，请重试或直接分享卡片');
    const { course, currentWeek } = check();
    return { image, course, currentWeek };
  });

  // 1.3.12 clients exchange wx.login and send a one-use challenge instead of the card key.
  // Keep that wire format while both clients use the same course and membership rules.
  const legacy = new Map<string, { key: string; openId: string; until: number }>();
  app.post('/api/course-share/session', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const body = object(request.body);
    const key = requiredText(body.key);
    lookup(key);
    const openId = await wechat.exchangeCode(requiredText(body.code, 256));
    const now = clock().getTime();
    if (legacy.size >= 1024) throw unavailable();
    const challenge = opaque();
    legacy.set(challenge, { key, openId, until: now + 60000 });
    setTimeout(() => legacy.delete(challenge), 60000).unref();
    return { challenge };
  });

  app.post('/api/course-share/open', async (request, reply): Promise<CourseLanding> => {
    reply.header('Cache-Control', 'no-store');
    const body = object(request.body);
    let key: string;
    let legacyOpenId: string | null = null;
    if (body.key !== undefined) {
      key = requiredText(body.key, 32);
    } else {
      const challenge = requiredText(body.challenge);
      const entry = legacy.get(challenge);
      legacy.delete(challenge);
      if (!entry || entry.until <= clock().getTime()) throw invalid();
      key = entry.key;
      legacyOpenId = entry.openId;
    }
    const card = lookup(key);
    const id = String(card.classId);
    const parent = request.headers.authorization ? authorize(request.headers.authorization, 'PARENT').subject : null;
    const family = parent ? db.prepare(`SELECT COUNT(*) AS players, COUNT(b.id) AS held
      FROM active_parent_players l JOIN registrations r USING(player_id) JOIN wechat_accounts a ON a.user_id=l.parent_id
      LEFT JOIN bookings b ON b.player_id=l.player_id AND b.class_id=? AND b.status='CONFIRMED'
      WHERE l.parent_id=? AND a.app_id=? AND (? IS NULL OR a.open_id=?) AND l.status='APPROVED' AND r.status='APPROVED'`)
      .get(id, parent, wechat.appId, legacyOpenId, legacyOpenId) : undefined;
    const member = !!family?.players;
    const row = service.sharedCourse(id);
    if (!row) return { state: 'CLOSED', member };
    const { course, trainingPlan, points } = row;
    const state = course.startsAt <= clock().toISOString() ? 'STARTED' :
      member && family?.players === family?.held ? 'BOOKED' : course.bookedCount >= course.capacity ? 'FULL' : 'OPEN';
    // A share opens one upcoming class without granting access to past weeks.
    if (state === 'STARTED' && !member && !row.currentWeek) return { state, member };
    return { state, member, currentWeek: row.currentWeek, changed: card.revision !== row.revision,
      course: member ? { ...course, trainingPlan, points } : course };
  });
}
