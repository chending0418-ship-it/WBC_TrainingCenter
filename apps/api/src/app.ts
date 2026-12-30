import type { DatabaseSync } from 'node:sqlite';
import { hoursPage,summaries,settleDue,trainingYear } from './training-hours.ts';
import { asSystem, auditError, registerOperationLog } from './operation-log.ts';
import Fastify from 'fastify';
import type { FastifyRequest } from 'fastify';
import { ApiError, bookingService } from './booking.ts';
import { registerCoachRoutes } from './coach.ts';
import { mockProfiles, seedDemo } from './database.ts';
import { applyForPlayer, familyPlayers, searchPlayers, selectedPlayer } from './player-links.ts';
import { dateInput, expectedRevision, integer, ledgerWindow, object, requiredText, selection } from './input.ts';
import { parentProfile, readContact, saveContact, saveParentProfile } from './parent-contact.ts';
import { readRegistration, submitRegistration } from './registration.ts';
import { registerSubscriptions } from './subscription-api.ts';
import type { MessageState, Templates } from './subscription-config.ts';
import { notificationWorker, startNotificationWorker } from './subscription-worker.ts';
import type { MessageClient } from './wechat-message-client.ts';
import { announcementPage, markAnnouncement, unreadAnnouncement } from './announcements.ts';
import { transaction } from './database.ts';
import { roleSessions } from './role-session.ts';
import { staffSchedule } from './staff-schedule.ts';
import { registerStaffRoutes } from './staff.ts';
import { venueDate } from './time.ts';
import { registerNoticeImages } from './notice-images.ts';
import { registerManualNotices } from './manual-notices.ts';
import { registerWebAdmin, webAdminUrl } from './web-admin.ts';
import { registerTrainingNotice, type TrainingNoticeClient } from './training-notice.ts';
import { registerCourseShares } from './course-share.ts';
import { wechatAuth } from './wechat-auth.ts';
import type { WechatLoginConfig } from './wechat-login.ts';

export function createApp(db: DatabaseSync, clock = () => new Date(),
  { demo = true, wechat, webAdminPassword, subscriptions, trainingNotice }: { demo?: boolean; wechat?: WechatLoginConfig; webAdminPassword?: string;
    trainingNotice?: TrainingNoticeClient;
    subscriptions?: { templates: Templates; state: MessageState; client?: MessageClient } } = {}
) {
  const app = Fastify({
    logger: false, bodyLimit: 4096, trustProxy: '127.0.0.1',
    rewriteUrl: request => webAdminUrl(request.url ?? '/')
  });
  registerOperationLog(app, db, clock);
  const service = bookingService(db, clock);
  const scheduling = staffSchedule(db, clock,service.releaseForClosure);
  if (demo && wechat) throw new Error('Demo sessions and WeChat login require separate environments.');
  const auth = wechat && wechatAuth(db, clock, wechat);
  const parents = roleSessions('PARENT', clock, '请重新登录家长端');
  const initialTime = clock();
  let seededDate = venueDate(initialTime);
  if (demo) seedDemo(db, initialTime);
  asSystem('schedule', () => scheduling.roll(initialTime));

  app.addHook('preHandler', async request => {
    const now = clock();
    if(request.url.startsWith('/api/'))settleDue(db,now.toISOString());
    const today = venueDate(now);
    if (seededDate !== today) {
      if (demo) seedDemo(db, now);
      asSystem('schedule', () => scheduling.roll(now));
      seededDate = today;
    }
  });
  const sweep=setInterval(()=>{try{settleDue(db,clock().toISOString());}catch(error){app.log.error(error);}},30000);
  sweep.unref();
  app.addHook('onClose',async()=>{clearInterval(sweep);});
  let stopNotifications: (() => Promise<void>) | undefined;
  if (auth && wechat) {
    registerCourseShares(app, db, clock, service, wechat, auth.authorize, subscriptions?.client);
    registerSubscriptions(app, db, clock, wechat.appId, subscriptions?.templates ?? {}, auth.authorize);
    if (subscriptions?.client) {
      const worker = notificationWorker(db, wechat.appId, subscriptions.templates, subscriptions.state, subscriptions.client, () => clock().getTime());
      app.addHook('onReady', async () => { stopNotifications = asSystem('notifications', () => startNotificationWorker(worker)); });
    }
  }
  app.addHook('onClose', async () => { await stopNotifications?.(); db.close(); });

  function user(request: FastifyRequest): string {
    const authorization = request.headers.authorization;
    return (auth ? auth.authorize(authorization, 'PARENT') : parents.authorize(authorization)).subject;
  }

  function player(request: FastifyRequest) {
    return selectedPlayer(db,user(request),request.headers['x-player-id']);
  }

  function parentSelection(body: Record<string, unknown>) {
    const requested = selection(body);
    if (requested.type === 'PRIVATE' && requested.courseTypeId !== undefined) {
      throw new ApiError(400, 'VALIDATION_ERROR', '私教课程类型由俱乐部设置');
    }
    return requested;
  }

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof ApiError) { auditError(error.code); return reply.code(error.status).send({ code: error.code, message: error.message }); }
    if (error instanceof Error && 'statusCode' in error &&
        typeof error.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 500) {
      auditError('VALIDATION_ERROR');
      return reply.code(error.statusCode).send({ code: 'VALIDATION_ERROR', message: '请求格式有误' });
    }
    auditError('INTERNAL_ERROR');
    console.error(error);
    return reply.code(500).send({ code: 'INTERNAL_ERROR', message: '服务暂时不可用，请重试' });
  });

  auth?.registerRoutes(app);
  app.get('/health', async () => ({ status: 'ok' }));
  if (demo) {
    app.post('/api/dev/session', async request => {
      const { profile } = object(request.body);
      if (!mockProfiles.some(name => name === profile) || typeof profile !== 'string') {
        throw new ApiError(400, 'VALIDATION_ERROR', '未知的演示账号');
      }
      return parents.create(profile);
    });
    app.delete('/api/dev/session', async (request, reply) => {
      parents.revoke(request.headers.authorization);
      return reply.code(204).send();
    });
  }

  app.get('/api/me/players', async request => {
    const parent = user(request);
    const rawYear=object(request.query).year;
    const year=rawYear===undefined?trainingYear(clock()):integer(Number(rawYear),2000,2100);
    const players=familyPlayers(db,parent);
    const approved=players.filter(p=>p.status==='APPROVED').map(p=>String(p.id));
    const accounts=summaries(db,approved,year,clock().toISOString());
    return {players:players.map(p=>({...p,annual:accounts.get(String(p.id))?.annual??false,...(rawYear===undefined?{}:{hours:accounts.get(String(p.id))})})),
      defaultId:selectedPlayer(db,parent,undefined)};
  });
  app.get('/api/me/player-search', async request => { user(request); return searchPlayers(db,object(request.query).q,clock()); });
  app.post('/api/me/player-links', async (request,reply) => {
    applyForPlayer(db,user(request),requiredText(object(request.body).playerId),clock().toISOString());
    return reply.code(204).send();
  });
  app.post('/api/me/players', async request => submitRegistration(db,user(request),request.body,clock(),false,
    { newKey: requiredText(object(request.body).requestKey) }));
  app.get('/api/me/announcements/unread', async request => ({ unread: unreadAnnouncement(db,user(request)) }));
  app.get('/api/me/announcements', async request => announcementPage(db,object(request.query).before,user(request)));
  app.put('/api/me/announcements/:id/read', async request => {
    const parent = user(request);
    return transaction(db, () => markAnnouncement(db,parent,integer(Number(object(request.params).id),1,Number.MAX_SAFE_INTEGER),
      integer(object(request.body).revision,1,Number.MAX_SAFE_INTEGER)));
  });
  app.get('/api/public/coaches',async()=>service.activeCoaches());
  app.get('/api/public/schedule', async () => service.publicSchedule());
  app.get('/api/schedule', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const parent = user(request), query = object(request.query);
    const fallback = query.fallback === 'public';
    const verified = db.prepare(`SELECT 1 FROM active_parent_players l JOIN registrations r USING(player_id)
      WHERE l.parent_id=? AND l.status='APPROVED' AND r.status='APPROVED' LIMIT 1`).get(parent);
    if (!verified) {
      if (fallback) return { access: 'PUBLIC', ...service.publicSchedule() };
      throw new ApiError(403, 'VERIFIED_FAMILY_REQUIRED', '仅已审核通过的队员家长可查看详细课表。可在「我的账户」注册或关联队员，或从首页浏览本周公开课表。');
    }
    const id = selectedPlayer(db,parent,request.headers['x-player-id']);
    const schedule = query.week ? service.weekSchedule(id,dateInput(query.week),parent) : service.schedule(id,query.view === 'week');
    return fallback ? { access: 'MEMBER', ...schedule } : schedule;
  });
  app.get('/api/me/child', async request => ({ child: service.child(player(request)) }));
  app.put('/api/me/child', async request => submitRegistration(db, user(request), request.body, clock(), true, { playerId: request.headers['x-player-id'] }).child);
  app.get('/api/me/registration', async request => {
    const profile = user(request);
    const id = player(request);
    const registration = readRegistration(db, id);
    return registration ? { registration: { ...registration, contact: readContact(db,profile) } } : { registration: null, draft: {
      child: service.child(id), contact: readContact(db, profile)
    } };
  });
  app.put('/api/me/registration', async request => submitRegistration(db, user(request), request.body, clock(), false, { playerId: request.headers['x-player-id'] }));
  app.get('/api/me/contact-profile', async request => parentProfile(db,user(request)));
  app.put('/api/me/contact-profile', async request => saveParentProfile(db,user(request),request.body));
  app.get('/api/me/contact', async request => ({ contact: readContact(db, user(request)) }));
  app.put('/api/me/contact', async request => saveContact(db, user(request), request.body));
  app.delete('/api/me/contact', async (request, reply) => {
    db.prepare('DELETE FROM parent_contacts WHERE user_id = ?').run(user(request));
    return reply.code(204).send();
  });
  app.get('/api/me/wallets', async request => service.wallets(user(request)));
  app.get('/api/me/account', async request => hoursPage(db,player(request),integer(Number(object(request.query).year??trainingYear(clock())),2000,2100),clock().toISOString(),ledgerWindow(object(request.query)).before));
  app.get('/api/me/bookings', async request => {
    const { view,period,after } = object(request.query);
    const family = view === 'family';
    const parent = user(request);
    const id = family ? parent : selectedPlayer(db,parent,request.headers['x-player-id']);
    if (!family && view !== 'pages') return service.bookings(id,-1,parent);
    if (!period) return { upcoming: service.bookingPage(id,'upcoming',undefined,family,parent),history: service.bookingPage(id,'history',undefined,family,parent) };
    if (period !== 'upcoming' && period !== 'history') throw new ApiError(400,'VALIDATION_ERROR','请选择预约类型');
    return service.bookingPage(id,period,after ? requiredText(after) : undefined,family,parent);
  });
  app.post('/api/bookings/quote', async request => {
    const selected = parentSelection(object(request.body));
    const quote = service.quote(player(request), selected);
    return selected.type === 'PRIVATE' ? { ...quote, venue: '场地待确认' } : quote;
  });
  app.post('/api/bookings', async request => {
    const profile = user(request);
    const body = object(request.body);
    return service.book(player(request), parentSelection(body), requiredText(body.requestKey), {
      parentId: profile, expectedRevision: expectedRevision(body.expectedRevision)
    });
  });
  app.post('/api/me/bookings/:id/cancellation', async (request, reply) => {
    const previous = object(request.body).deniedCancelId;
    service.requestCancellation(requiredText(object(request.params).id), user(request), previous ? requiredText(previous) : null);
    return reply.code(204).send();
  });
  const authorizeWeb = registerWebAdmin(app, clock, demo, webAdminPassword);
  registerTrainingNotice(app, db, clock, authorizeWeb, trainingNotice);
  registerNoticeImages(app, db, clock, authorizeWeb);
  registerManualNotices(app, db, clock, authorizeWeb);
  registerStaffRoutes(app, db, clock, service, scheduling, demo, auth && (header => auth.authorize(header, 'ADMIN')), authorizeWeb, wechat?.appId);
  registerCoachRoutes(app, db, clock, demo, auth && (header => auth.authorize(header, 'COACH')));
  return app;
}
