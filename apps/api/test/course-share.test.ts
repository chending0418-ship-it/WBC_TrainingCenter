import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { createApp } from '../src/app.ts';
import { openDatabase, seedDemo } from '../src/database.ts';
import { wechatMessageClient } from '../src/wechat-message-client.ts';
import { wechatLoginConfig } from '../src/wechat-login.ts';

const plan = { date: '2030-12-31', title: '打击专项训练', startMinute: 810, duration: 90, classKind: 'SMALL',
  capacity: 5, venue: '三号道', trainingPlan: '不公开的训练计划', coachId: 'li', requestKey: 'single' };
async function fixture(t: TestContext, offline = false) {
  const db = openDatabase(':memory:');
  let now = new Date('2030-12-31T00:00:00.000Z');
  seedDemo(db, now);
  const codes: Record<string, unknown>[] = [];
  db.exec(`INSERT INTO wechat_accounts(user_id,app_id,open_id,is_admin) VALUES
    ('parent','wbc','parent',0),('other-parent','wbc','other-parent',0),('new-parent','wbc','admin',1)`);
  const senders: string[] = [];
  const request = async (input: Parameters<typeof fetch>[0], options?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === '/sns/jscode2session') return Response.json({
      openid: url.searchParams.get('js_code')
    });
    if (url.pathname === '/cgi-bin/stable_token') return Response.json({ access_token: 'test-token', expires_in: 3600 });
    if (url.pathname === '/wxa/getwxacodeunlimit') {
      assert.equal(options?.method, 'POST');
      assert.equal(url.searchParams.get('access_token'), 'test-token');
      codes.push(JSON.parse(String(options?.body)));
      if (offline) return Response.json({ errcode: 41030 });
      return new Response(new Uint8Array([255,216,255,0,255,217]));
    }
    assert.equal(url.pathname, '/cgi-bin/message/wxopen/activityid/create');
    assert.equal(url.searchParams.get('access_token'), 'test-token');
    senders.push(url.searchParams.get('openid')!);
    if (offline) throw new Error('WeChat unavailable');
    return Response.json({ activity_id: randomUUID() });
  };
  const app = createApp(db, () => now, { demo: false, webAdminPassword: 'isolated',
    wechat: wechatLoginConfig('wbc','test', request), subscriptions: { templates: {}, state: 'trial',
      client: wechatMessageClient('wbc', 'test', request) } });
  t.after(() => app.close());
  async function post(url: string, payload: object, token = '', status = 200) {
    const result = await app.inject({ url, method: 'POST', payload,
      headers: token ? { authorization: 'Bearer ' + token } : {} });
    assert.equal(result.statusCode, status, result.body);
    return result.json();
  }
  async function login(code: string, role: string) {
    const identity = await post('/api/auth/wechat', { code });
    return (await post('/api/auth/role', { role }, identity.token)).token as string;
  }
  const admin = await login('admin','ADMIN');
  const parent = await login('parent','PARENT');
  const create = (input = plan) => post('/api/admin/classes', input, admin);
  const share = (id: string, token = admin, status = 200) => post('/api/admin/course-share', { id, mode: 'standard' }, token, status);
  const open = (card: { key: string }, token = '', status = 200) => post('/api/course-share/open', { key: card.key }, token, status);
  const code = (key: string, version = 'trial', token = admin, status = 200) =>
    post('/api/admin/course-share/code', { key, version }, token, status);
  return { app, db, post, admin, parent, create, share, open, login, senders, code, codes,
    advance: (hours: number) => { now = new Date(now.getTime() + hours * 3600000); } };
}

test('一次与周期排课精确返回新建班次，幂等重试不重建，模板不可发', async t => {
  const { create, db, share } = await fixture(t);
  const one = await create();
  assert.equal(one.count, 1);
  assert.equal(one.created.length, 1);
  assert.deepEqual(await create(), one);
  const weekly = { ...plan, requestKey: 'weekly', weekdays: [3,5], startMinutes: [750,930] };
  const result = await create(weekly);
  assert.ok(result.count >= 8);
  assert.equal(result.count, result.created.length);
  assert.deepEqual(await create(weekly), result);
  assert.deepEqual(result.created, db.prepare(`SELECT class_id AS id, starts_at AS startsAt
    FROM template_occurrences ORDER BY starts_at`).all().map(row => ({ ...row })));
  await share(String(db.prepare('SELECT id FROM class_templates').get()!.id), undefined, 409);
});

test('仅小程序当前管理员可发起分享，无需微信活动，撤权和角色切换立即生效', async t => {
  const { admin, parent, share, post, db, senders, login } = await fixture(t);
  const id = '2030-12-31-strength';
  const web = await post('/wbctraining/admin/api/session', { password: 'isolated' });
  for (const token of ['', web.token, parent, await login('admin','COACH'), await login('admin','PARENT')])
    await share(id, token, 401);
  assert.equal(senders.length, 0);
  const card = await share(id);
  assert.deepEqual(senders, []);
  assert.equal(card.activityId, undefined);
  assert.match(card.key, /^[a-zA-Z0-9_-]{32}$/);
  assert.equal(card.course.classKind, 'SMALL');
  assert.ok(!('trainingPlan' in card.course || 'attendees' in card.course || 'points' in card.course));
  await post('/api/auth/role', { role: 'PARENT' }, admin);
  await share(id, admin, 401);
  db.exec("UPDATE wechat_accounts SET is_admin=0 WHERE open_id='admin'");
  await post('/api/course-share/open', { key: card.key }, '', 403);
});

test('普通卡片可重复转发、扫码打开，班次 ID、伪造或过期链接无效', async t => {
  const { open, share, post, advance, db } = await fixture(t);
  const card = await share('2030-12-31-stability');
  await open({ key: 'forged' }, '', 403);
  await open({ key: card.course.id }, '', 403);
  await post('/api/course-share/open', { id: card.course.id }, '', 400);
  for (let n = 0; n < 3; n++) assert.equal((await open(card)).course.id, card.course.id);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM operation_events WHERE route='/api/course-share/session'").get()?.n, 0);
  advance(120 * 24);
  await open(card, '', 403);
});

test('旧卡可在新客户端直接打开，兼容旧客户端的一次性登录回执和身份匹配', async t => {
  const { open, post, admin, parent, advance, senders } = await fixture(t);
  const card = await post('/api/admin/course-share', { id: '2030-12-31-stability' }, admin);
  assert.ok(card.activityId);
  assert.deepEqual(senders, ['admin']);
  assert.equal((await open(card)).state, 'OPEN');
  const session = (code: string) => post('/api/course-share/session', { key: card.key, code });
  const payload = await session('parent');
  assert.equal((await post('/api/course-share/open', { ...payload, encryptedData: 'legacy', iv: 'legacy' }, parent)).member, true);
  await post('/api/course-share/open', payload, parent, 403);
  assert.equal((await post('/api/course-share/open', await session('visitor'), parent)).member, false);
  const expired = await session('parent');
  advance(1);
  await post('/api/course-share/open', expired, '', 403);
});

test('带码图片与卡片指向同一节课，按版本取码，拒绝跨管理员、停开和未授权操作', async t => {
  const { code, codes, share, open, db, parent, login } = await fixture(t);
  const card = await share('2030-12-31-strength');
  await code(card.key, 'bad', undefined, 400);
  await code(card.key, 'trial', parent, 401);
  await code('forged', 'trial', undefined, 403);
  db.exec("UPDATE wechat_accounts SET is_admin=1 WHERE open_id='other-parent'");
  await code(card.key, 'trial', await login('other-parent', 'ADMIN'), 403);
  assert.equal(codes.length, 0);
  db.prepare("UPDATE class_sessions SET venue='三号道' WHERE id=?").run(card.course.id);
  for (const version of ['trial', 'release', 'develop']) {
    const result = await code(card.key, version);
    assert.equal(result.course.venue, '三号道');
    assert.ok(!('trainingPlan' in result.course || 'points' in result.course));
    assert.ok(result.image);
    const body = codes.at(-1)!;
    assert.deepEqual(body, { scene: card.key, page: 'pages/shared-class/index', env_version: version, check_path: version === 'release', width: 430 });
    assert.equal((await open({ key: String(body.scene) })).course.id, card.course.id);
  }
  db.prepare("UPDATE class_sessions SET status='CLOSED' WHERE id=?").run(card.course.id);
  await code(card.key, 'trial', undefined, 409);
  assert.equal(codes.length, 3);
});

test('收卡按当前关联权限只读一节，访客不建账户', async t => {
  const { db, open, create, share, parent, login } = await fixture(t);
  const card = await share((await create()).created[0].id);
  const guest = await open(card);
  assert.equal(guest.member, false);
  assert.equal(guest.course.title, plan.title);
  assert.ok(!('points' in guest.course || 'trainingPlan' in guest.course));
  assert.equal(db.prepare("SELECT 1 FROM wechat_accounts WHERE open_id='visitor'").get(), undefined);
  assert.equal((await open(card, parent)).course.trainingPlan, plan.trainingPlan);
  assert.equal((await open(card, await login('visitor', 'PARENT'))).member, false);
});

test('下周和第 30 天的卡片、扫码均可查看单节安排，游客课表仍限本周，费用和训练计划仅成员可见', async t => {
  const { app, db, open, share, code, codes, parent, login } = await fixture(t);
  const visitor = await login('visitor', 'PARENT');
  for (const id of ['2031-01-06-stability', '2031-01-29-strength']) {
    db.prepare('UPDATE class_sessions SET training_plan=? WHERE id=?').run(plan.trainingPlan, id);
    const card = await share(id);
    assert.equal(card.currentWeek, false);
    const poster = await code(card.key);
    assert.deepEqual(poster.course, card.course);
    assert.equal(codes.at(-1)?.scene, card.key);
    for (const token of ['', visitor]) {
      const result = await open(card, token);
      assert.equal(result.state, 'OPEN');
      assert.equal(result.member, false);
      assert.deepEqual(result.course, card.course);
      assert.ok(!('trainingPlan' in result.course || 'points' in result.course || 'attendees' in result.course));
      assert.ok(result.course.title && result.course.startsAt && result.course.endsAt && result.course.coachName && result.course.venue);
      assert.equal(result.course.capacity - result.course.bookedCount, card.course.capacity);
    }
    const member = await open(card, parent);
    assert.equal(member.course.trainingPlan, plan.trainingPlan);
    assert.equal(member.course.points, 60);
    db.prepare('UPDATE class_sessions SET venue=? WHERE id=?').run('新训练场地', id);
    const updated = await open(card);
    assert.equal(updated.changed, true);
    assert.equal(updated.course.venue, '新训练场地');
  }
  const schedule = (await app.inject('/api/public/schedule')).json();
  assert.equal(schedule.lastDate, '2031-01-05');
  assert.ok(schedule.courses.length > 0);
  assert.ok(schedule.courses.every((course: { startsAt: string }) => course.startsAt < '2031-01-05T16:00:00.000Z'));
});

test('余位按实时预约变化，保留原预核和申请，满员或停开后旧卡不可再约', async t => {
  const { post, parent, open, create, share, db } = await fixture(t);
  const id = (await create()).created[0].id;
  const card = await share(id);
  assert.equal(card.course.capacity - card.course.bookedCount, 5);
  const selection = { type: 'GROUP', classSessionId: id };
  const quote = await post('/api/bookings/quote', selection, parent);
  const booking = await post('/api/bookings', { ...selection, requestKey: 'book', expectedRevision: quote.revision }, parent);
  assert.equal(booking.status, 'PENDING');
  assert.equal((await open(card, parent)).state, 'BOOKED');
  const guest = await open(card);
  assert.equal(guest.course.capacity - guest.course.bookedCount, 4);
  assert.equal(guest.changed, false);
  db.prepare("UPDATE class_sessions SET venue='二号道',capacity=1 WHERE id=?").run(id);
  const full = await open(card);
  assert.equal(full.changed, true);
  assert.equal(full.state, 'FULL');
  await share(id, undefined, 409);
  db.prepare("UPDATE class_sessions SET status='CLOSED' WHERE id=?").run(id);
  assert.equal((await open(card)).state, 'CLOSED');
  await share(id, undefined, 409);
});

test('删除和已开课班次不允许新发，旧卡显示最新状态', async t => {
  const { share, db, open, advance } = await fixture(t);
  const id = '2030-12-31-strength';
  const card = await share(id);
  advance(3);
  assert.equal((await open(card)).state, 'STARTED');
  await share(id, undefined, 409);
  db.prepare("UPDATE class_sessions SET deleted_at=starts_at WHERE id=?").run(id);
  assert.equal((await open(card)).state, 'CLOSED');
  await share(id, undefined, 409);
});

test('已过周的旧卡向游客只显示已开课状态', async t => {
  const { share, open, advance } = await fixture(t);
  const card = await share('2030-12-31-strength');
  advance(7 * 24);
  assert.deepEqual(await open(card), { state: 'STARTED', member: false });
});

test('微信活动及取码失败时普通卡片仍可转发，保留排课', async t => {
  const { create, db, share, code, open, admin, post } = await fixture(t, true);
  const id = (await create()).created[0].id;
  const card = await share(id);
  await post('/api/admin/course-share', { id }, admin, 503);
  assert.equal((await code(card.key, 'trial', undefined, 503)).code, 'CODE_UNAVAILABLE');
  assert.equal((await open(card)).course.id, id);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM course_shares').get()?.n, 1);
  assert.equal(db.prepare('SELECT title FROM class_sessions WHERE id=?').get(id)?.title, plan.title);
});
