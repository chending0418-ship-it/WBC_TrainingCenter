import { strict as assert } from 'node:assert';
import { createCipheriv, randomBytes, randomUUID } from 'node:crypto';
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
  const sessionKey = randomBytes(16);
  db.exec(`INSERT INTO wechat_accounts(user_id,app_id,open_id,is_admin) VALUES
    ('parent','wbc','parent',0),('other-parent','wbc','other-parent',0),('new-parent','wbc','admin',1)`);
  const senders: string[] = [];
  const request = async (input: Parameters<typeof fetch>[0]) => {
    const url = new URL(String(input));
    if (url.pathname === '/sns/jscode2session') return Response.json({
      openid: url.searchParams.get('js_code'), session_key: sessionKey.toString('base64')
    });
    if (url.pathname === '/cgi-bin/stable_token') return Response.json({ access_token: 'test-token', expires_in: 3600 });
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
    assert.ok(!result.body.includes(sessionKey.toString('base64')));
    return result.json();
  }
  async function login(code: string, role: string) {
    const identity = await post('/api/auth/wechat', { code });
    return (await post('/api/auth/role', { role }, identity.token)).token as string;
  }
  const admin = await login('admin','ADMIN');
  const parent = await login('parent','PARENT');
  const create = (input = plan) => post('/api/admin/classes', input, admin);
  const share = (id: string, token = admin, status = 200) => post('/api/admin/course-share', { id }, token, status);
  async function proof(card: { key: string; activityId: string }, code = 'parent', appid = 'wbc') {
    const { challenge } = await post('/api/course-share/session', { key: card.key, code });
    const iv = randomBytes(16);
    const cipher = createCipheriv('aes-128-cbc', sessionKey, iv);
    const payload = JSON.stringify({ activityId: card.activityId, watermark: { appid, timestamp: now.getTime() / 1000 } });
    const encryptedData = Buffer.concat([cipher.update(payload), cipher.final()]).toString('base64');
    return { challenge, iv: iv.toString('base64'), encryptedData };
  }
  const open = (body: object, token = '', status = 200) => post('/api/course-share/open', body, token, status);
  return { db, post, admin, parent, create, share, proof, open, login, senders,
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

test('仅当前管理员可准备卡片，微信绑定发起账号，撤权和角色切换立即生效', async t => {
  const { admin, parent, share, post, db, senders, login } = await fixture(t);
  const id = '2030-12-31-strength';
  const web = await post('/wbctraining/admin/api/session', { password: 'isolated' });
  for (const token of ['', web.token, parent, await login('admin','COACH'), await login('admin','PARENT')])
    await share(id, token, 401);
  assert.equal(senders.length, 0);
  const card = await share(id);
  assert.deepEqual(senders, ['admin']);
  assert.equal(card.course.classKind, 'SMALL');
  assert.ok(!('trainingPlan' in card.course || 'attendees' in card.course || 'points' in card.course));
  await post('/api/auth/role', { role: 'PARENT' }, admin);
  await share(id, admin, 401);
  db.exec("UPDATE wechat_accounts SET is_admin=0 WHERE open_id='admin'");
  await post('/api/course-share/session', { key: card.key, code: 'parent' }, '', 403);
});

test('无票据、错误活动、错误应用、重复使用和过期均不能打开', async t => {
  const { open, share, proof, post, advance } = await fixture(t);
  const card = await share('2030-12-31-stability');
  await post('/api/course-share/session', { key: 'forged', code: 'parent' }, '', 403);
  await open({ valid: true, challenge: 'forged' }, '', 403);
  await open(await proof({ ...card, activityId: 'wrong' }), '', 403);
  await open(await proof(card, 'parent', 'wrong'), '', 403);
  const payload = await proof(card);
  assert.equal((await open(payload)).state, 'OPEN');
  await open(payload, '', 403);
  const old = await proof(card);
  advance(1);
  const fresh = await proof(card);
  await open({ ...old, challenge: fresh.challenge }, '', 403);
  await open(old, '', 403);
  advance(120 * 24);
  await post('/api/course-share/session', { key: card.key, code: 'parent' }, '', 403);
});

test('收卡按当前关联权限只读一节，访客不建账户，跨周隐藏安排', async t => {
  const { db, open, create, share, proof, parent, login } = await fixture(t);
  const card = await share((await create()).created[0].id);
  const guest = await open(await proof(card, 'visitor'));
  assert.equal(guest.member, false);
  assert.equal(guest.course.title, plan.title);
  assert.ok(!('points' in guest.course || 'trainingPlan' in guest.course));
  assert.equal(db.prepare("SELECT 1 FROM wechat_accounts WHERE open_id='visitor'").get(), undefined);
  assert.equal((await open(await proof(card), parent)).course.trainingPlan, plan.trainingPlan);
  assert.equal((await open(await proof(card, 'visitor'), parent)).member, false);
  const later = await share('2031-01-06-stability');
  assert.equal(later.currentWeek, false);
  assert.deepEqual(await open(await proof(later)), { state: 'RESTRICTED', member: false });
  assert.equal((await open(await proof(later, 'admin'), await login('admin','PARENT'))).state, 'RESTRICTED');
  assert.equal((await open(await proof(later), parent)).course.id, '2031-01-06-stability');
});

test('余位按实时预约变化，保留原预核和申请，满员或停开后旧卡不可再约', async t => {
  const { post, parent, open, create, share, proof, db } = await fixture(t);
  const id = (await create()).created[0].id;
  const card = await share(id);
  assert.equal(card.course.capacity - card.course.bookedCount, 5);
  const selection = { type: 'GROUP', classSessionId: id };
  const quote = await post('/api/bookings/quote', selection, parent);
  const booking = await post('/api/bookings', { ...selection, requestKey: 'book', expectedRevision: quote.revision }, parent);
  assert.equal(booking.status, 'PENDING');
  assert.equal((await open(await proof(card), parent)).state, 'BOOKED');
  const guest = await open(await proof(card));
  assert.equal(guest.course.capacity - guest.course.bookedCount, 4);
  assert.equal(guest.changed, false);
  db.prepare("UPDATE class_sessions SET venue='二号道',capacity=1 WHERE id=?").run(id);
  const full = await open(await proof(card));
  assert.equal(full.changed, true);
  assert.equal(full.state, 'FULL');
  await share(id, undefined, 409);
  db.prepare("UPDATE class_sessions SET status='CLOSED' WHERE id=?").run(id);
  assert.equal((await open(await proof(card))).state, 'CLOSED');
  await share(id, undefined, 409);
});

test('删除和已开课班次不允许新发，旧卡显示最新状态', async t => {
  const { share, db, open, proof, advance } = await fixture(t);
  const id = '2030-12-31-strength';
  const card = await share(id);
  advance(3);
  assert.equal((await open(await proof(card))).state, 'STARTED');
  await share(id, undefined, 409);
  db.prepare("UPDATE class_sessions SET deleted_at=starts_at WHERE id=?").run(id);
  assert.equal((await open(await proof(card))).state, 'CLOSED');
  await share(id, undefined, 409);
});

test('私密活动创建失败时没有可发卡片，已保存的排课不回滚', async t => {
  const { create, db, share } = await fixture(t, true);
  const id = (await create()).created[0].id;
  assert.equal((await share(id, undefined, 503)).code, 'SHARING_UNAVAILABLE');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM course_shares').get()?.n, 0);
  assert.equal(db.prepare('SELECT title FROM class_sessions WHERE id=?').get(id)?.title, plan.title);
});
