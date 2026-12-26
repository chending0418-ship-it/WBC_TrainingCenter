import { createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance } from 'fastify';
import type { CourseCard, CourseLanding } from '../../../packages/shared/contracts.js';
import { ApiError, type bookingService } from './booking.ts';
import { object, requiredText } from './input.ts';
import type { WechatLoginConfig } from './wechat-login.ts';
import type { MessageClient } from './wechat-message-client.ts';
import type { wechatAuth } from './wechat-auth.ts';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const opaque = () => randomBytes(24).toString('base64url');
const invalid = () => new ApiError(403, 'INVALID_CARD', '无法验证这张卡片，请从微信原消息重新打开');
const unavailable = () => new ApiError(503, 'SHARING_UNAVAILABLE', '暂时无法准备私密卡片，请稍后重试');
type Proof = { key: string; openId: string; sessionKey: string; until: number };

// WeChat encrypts the recipient's activity under that login's session key.
// Never rely on the client-provided valid flag or accept a bare activity ID from the client.
function verify(proof: Proof, body: Record<string, unknown>, appId: string, expectedHash: string, now: number) {
  try {
    const decipher = createDecipheriv('aes-128-cbc', Buffer.from(proof.sessionKey, 'base64'),
      Buffer.from(requiredText(body.iv, 64), 'base64'));
    const clear = Buffer.concat([decipher.update(Buffer.from(requiredText(body.encryptedData, 3072), 'base64')),
      decipher.final()]).toString('utf8');
    const data = JSON.parse(clear);
    if (data.watermark?.appid !== appId || !Number.isSafeInteger(data.watermark.timestamp) ||
        Math.abs(now - data.watermark.timestamp * 1000) > 300000 ||
        hash(data.activityId ?? data.activity_id) !== expectedHash) throw invalid();
  } catch { throw invalid(); }
}

export function registerCourseShares(app: FastifyInstance, db: DatabaseSync, clock: () => Date,
  service: ReturnType<typeof bookingService>, wechat: WechatLoginConfig,
  authorize: ReturnType<typeof wechatAuth>['authorize'], client?: MessageClient) {
  const proofs = new Map<string, Proof>();
  function lookup(key: string) {
    const card = db.prepare(`SELECT s.class_id AS classId, s.activity_hash AS activityHash, s.revision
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

  // This deliberately bypasses the Web admin fallback. Only a live mini-program ADMIN can create a card.
  app.post('/api/admin/course-share', async (request, reply): Promise<CourseCard> => {
    reply.header('Cache-Control', 'no-store');
    const sender = () => authorize(request.headers.authorization, 'ADMIN').subject;
    const userId = sender();
    const id = requiredText(object(request.body).id);
    eligible(id);
    const account = db.prepare('SELECT open_id FROM wechat_accounts WHERE user_id=? AND app_id=?').get(userId, wechat.appId);
    if (!client?.createActivity || !account) throw unavailable();
    const activityId = await client.createActivity(String(account.open_id)).catch(() => { throw unavailable(); });
    if (sender() !== userId) throw invalid();
    const { course, revision, currentWeek } = eligible(id);
    const key = opaque();
    const now = clock().getTime();
    db.prepare('DELETE FROM course_shares WHERE expires_at<=?').run(now);
    db.prepare('INSERT INTO course_shares(token_hash,activity_hash,class_id,sender,revision,expires_at) VALUES(?,?,?,?,?,?)')
      .run(hash(key), hash(activityId), id, userId, revision, now + 120 * 86400000);
    return { key, activityId, currentWeek, course };
  });

  // Exchange wx.login before wx.authPrivateMessage. No visitor account is created.
  app.post('/api/course-share/session', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const body = object(request.body);
    const key = requiredText(body.key);
    lookup(key);
    if (!wechat.exchangeSession) throw unavailable();
    const { openId, sessionKey } = await wechat.exchangeSession(requiredText(body.code, 256));
    if (!sessionKey) throw invalid();
    const now = clock().getTime();
    for (const [token, proof] of proofs) if (proof.until <= now) proofs.delete(token);
    if (proofs.size >= 1024) throw unavailable();
    const challenge = opaque();
    proofs.set(challenge, { key, openId, sessionKey, until: now + 60000 });
    const timer = setTimeout(() => proofs.delete(challenge), 60000);
    timer.unref();
    return { challenge };
  });

  app.post('/api/course-share/open', async (request, reply): Promise<CourseLanding> => {
    reply.header('Cache-Control', 'no-store');
    const body = object(request.body);
    const challenge = requiredText(body.challenge);
    const proof = proofs.get(challenge);
    proofs.delete(challenge);
    if (!proof || proof.until <= clock().getTime()) throw invalid();
    const card = lookup(proof.key);
    verify(proof, body, wechat.appId, String(card.activityHash), clock().getTime());
    const id = String(card.classId);
    const parent = request.headers.authorization ? authorize(request.headers.authorization, 'PARENT').subject : null;
    const family = parent ? db.prepare(`SELECT COUNT(*) AS players, COUNT(b.id) AS held
      FROM active_parent_players l JOIN registrations r USING(player_id) JOIN wechat_accounts a ON a.user_id=l.parent_id
      LEFT JOIN bookings b ON b.player_id=l.player_id AND b.class_id=? AND b.status='CONFIRMED'
      WHERE l.parent_id=? AND a.app_id=? AND a.open_id=? AND l.status='APPROVED' AND r.status='APPROVED'`)
      .get(id, parent, wechat.appId, proof.openId) : undefined;
    const member = !!family?.players;
    const row = service.sharedCourse(id);
    if (!row) return { state: 'CLOSED', member };
    if (!member && !row.currentWeek) return { state: 'RESTRICTED', member };
    const { course, trainingPlan, points } = row;
    const state = course.startsAt <= clock().toISOString() ? 'STARTED' :
      member && family?.players === family?.held ? 'BOOKED' : course.bookedCount >= course.capacity ? 'FULL' : 'OPEN';
    return { state, member, changed: card.revision !== row.revision,
      course: member ? { ...course, trainingPlan, points } : course };
  });
}
