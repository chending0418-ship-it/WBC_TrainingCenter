import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { FastifyInstance } from 'fastify';
import type { HourAccount, Booking, BookingSelection, ManagedLesson, PublicSchedule, Registration, Schedule } from '../../../packages/shared/contracts.js';
import { createApp } from '../src/app.ts';
import { legacyDatabase } from './legacy-database.ts';
import { openDatabase } from '../src/database.ts';
import { addDays, dateAt } from '../src/time.ts';

const date = '2030-12-31';
const now = () => new Date(dateAt(date, 480));
const group = { type: 'GROUP', classSessionId: date + '-strength' } satisfies BookingSelection;
function privateTraining(start: number, end: number, coachId = 'li', day = date): Extract<BookingSelection, { type: 'PRIVATE' }> {
  return { type: 'PRIVATE', coachId, startsAt: dateAt(day, start), endsAt: dateAt(day, end) };
}

function fixture(context: TestContext, path = ':memory:', clock = now) {
  const db = openDatabase(path);
  const app = createApp(db, clock);
  context.after(() => app.close());
  return { db, app };
}

async function login(app: FastifyInstance, profile = 'parent') {
  const response = await app.inject({ method: 'POST', url: '/api/dev/session', payload: { profile } });
  assert.equal(response.statusCode, 200);
  return { authorization: 'Bearer ' + response.json<{ token: string }>().token };
}

async function adminSession(app: FastifyInstance) {
  const response = await app.inject({ method: 'POST', url: '/api/admin/session',
    payload: { password: process.env.WBC_ADMIN_PASSWORD ?? 'wbc-demo-2026' } });
  assert.equal(response.statusCode, 200);
  return { authorization: 'Bearer ' + response.json<{ token: string }>().token };
}

function book(app: FastifyInstance, headers: Awaited<ReturnType<typeof login>>, selection: BookingSelection, key: string) {
  return app.inject({ method: 'POST', url: '/api/bookings', headers, payload: { ...selection, requestKey: key } });
}

async function account(app: FastifyInstance, headers: Awaited<ReturnType<typeof login>>) {
  const response = await app.inject({ url: '/api/me/account', headers });
  assert.equal(response.statusCode, 200);
  return response.json<HourAccount>();
}

test('游客只看到已发布的团课安排，公开名额随预约更新', async context => {
  const { app, db } = fixture(context);
  db.prepare('UPDATE class_sessions SET capacity = 1 WHERE id = ?').run(group.classSessionId);
  const readPublic = async () => {
    const response = await app.inject({ url: '/api/public/schedule' });
    assert.equal(response.statusCode, 200);
    return response.json<PublicSchedule>();
  };
  const before = await readPublic();
  assert.deepEqual(Object.keys(before).sort(), ['courses', 'lastDate', 'today']);
  assert.ok(before.courses.some(course => course.id === group.classSessionId));
  for (const course of before.courses) {
    assert.deepEqual(Object.keys(course).sort(), ['bookedCount','capacity','classKind', 'coachName', 'courseTypeName', 'endsAt', 'id', 'startsAt', 'title', 'venue']);
  }

  const parent = await login(app);
  assert.equal((await book(app, parent, group, 'full-group')).statusCode, 200);
  assert.equal((await book(app, parent, privateTraining(1050, 1110), 'private-lesson')).statusCode, 410);
  const after=await readPublic();assert.equal(after.courses.find(row=>row.id===group.classSessionId)?.bookedCount,1);
  assert.deepEqual(after.courses.map(row=>row.id),before.courses.map(row=>row.id));
  for (const url of ['/api/schedule?view=week', '/api/me/bookings']) {
    assert.equal((await app.inject({ url })).statusCode, 401);
  }
  for (const url of ['/api/bookings/quote', '/api/bookings']) {
    assert.equal((await app.inject({ method: 'POST', url, payload: group })).statusCode, 401);
  }
  db.prepare("UPDATE class_sessions SET status = 'CLOSED' WHERE id = ?").run(group.classSessionId);
  assert.ok(!(await readPublic()).courses.some(course => course.id === group.classSessionId));
});

test('公开课表在上海周一零点换周，跨年仍只公开本周且不返回训练计划', async context => {
  let clock = new Date(dateAt('2030-12-23'));
  const { app, db } = fixture(context, ':memory:', () => clock);
  const plan = '内野分组传接球';
  db.prepare('UPDATE class_sessions SET training_plan = ?').run(plan);
  const query = '/api/public/schedule?date=2031-01-06&days=30&view=week';
  for (const [instant, monday, sunday] of [
    ['2030-12-29T15:59:59.999Z', '2030-12-23', '2030-12-29'],
    ['2030-12-29T16:00:00.000Z', '2030-12-30', '2031-01-05']
  ]) {
    clock = new Date(instant);
    const response = await app.inject({ url: query });
    const week = response.json<PublicSchedule>();
    assert.equal(week.lastDate, sunday);
    assert.deepEqual(week.courses.map(row => row.id), Array.from({ length: 7 }, (_, i) =>
      ['-strength', '-stability'].map(suffix => addDays(monday, i) + suffix)).flat());
    assert.ok(!response.body.includes('trainingPlan') && !response.body.includes(plan));
  }
  const member = await login(app);
  const schedule = (await app.inject({ url: '/api/schedule?view=week', headers: member })).json<Schedule>();
  assert.ok(schedule.courses.some(row => row.id === '2031-01-06-strength' && row.trainingPlan === plan));
});

test('申请占用小时，确认后持续占用，缺席在结束时只结算一次', async context=>{
  let clock=now();
  const {app,db}=fixture(context,':memory:',()=>clock);
  const parent=await login(app), admin=await adminSession(app);
  const request=await book(app,parent,group,'hold'), id=request.json().id;
  assert.equal(request.statusCode,200);
  assert.equal((await book(app,parent,group,'hold')).json().id,id);
  assert.deepEqual((await account(app,parent)).small,{remaining:1200,held:60,available:1140,used:0,
    breakdown:{purchased:1200,added:0,charged:0,deducted:0}});
  for(let i=0;i<2;i++)assert.equal((await app.inject({method:'POST',url:'/api/admin/bookings/'+id+'/approve',headers:admin})).statusCode,204);
  assert.equal((await account(app,parent)).small.held,60);
  clock=new Date(dateAt(date,660));
  for(let i=0;i<2;i++)assert.deepEqual((await account(app,parent)).small,{remaining:1140,held:0,available:1140,used:60,
    breakdown:{purchased:1200,added:0,charged:60,deducted:0}});
  assert.equal(db.prepare("SELECT count(*) AS n FROM hour_entries WHERE booking_id=? AND kind='USE'").get(id)?.n,1);
});

test('另一个家长看到四人团课的实际占位，不同班型分别计算名额', async context => {
  const { app, db } = fixture(context);
  db.prepare('UPDATE class_sessions SET capacity = 4 WHERE id = ?').run(group.classSessionId);
  const applicant = await login(app);
  const observer = await login(app, 'other-parent');
  const admin = await adminSession(app);
  async function checkSeats(occupied: number) {
    const result = await app.inject({ url: '/api/schedule', headers: observer });
    assert.equal(result.statusCode, 200);
    const course = result.json<Schedule>().courses.find(row => row.id === group.classSessionId);
    assert.equal(course?.capacity, 4);
    assert.equal(course.bookedCount, occupied);
  }
  async function applyAndDecide(selection: BookingSelection, key: string, decision: 'approve' | 'reject', held: number) {
    const result = await book(app, applicant, selection, key);
    assert.equal(result.statusCode, 200);
    const booking = result.json<Booking>();
    assert.equal(booking.status, 'PENDING');
    await checkSeats(held);
    const url = '/api/admin/bookings/' + booking.id;
    const response = decision === 'approve'
      ? await app.inject({ method: 'POST', headers: admin, url: url + '/approve' })
      : await app.inject({ method: 'DELETE', headers: admin, url });
    assert.equal(response.statusCode, 204);
  }
  await applyAndDecide({type:'GROUP',classSessionId:date+'-stability'}, 'large', 'approve', 0);
  await checkSeats(0);
  await applyAndDecide(group, 'first-group', 'reject', 1);
  await checkSeats(0);
  await applyAndDecide(group, 'second-group', 'approve', 1);
  await checkSeats(1);
});

test('管理员课程日程只显示已确认队员，保留待审占位并隔离家长权限', async context => {
  const { app } = fixture(context, ':memory:', () => new Date(dateAt(date)));
  const parent = await login(app);
  const admin = await adminSession(app);
  const path = '/api/admin/schedule?date=' + date + '&view=week';
  assert.ok([401, 403].includes((await app.inject({ url: path, headers: parent })).statusCode));
  async function schedule() {
    const response = await app.inject({ url: path, headers: admin });
    assert.equal(response.statusCode, 200);
    return response.json<ManagedLesson[]>();
  }
  const groupBooking = (await book(app, parent, group, 'group-roster')).json<Booking>();
  async function check(occupied: number, confirmed: boolean) {
    const lessons = await schedule();
    const lesson = lessons.find(row => row.id === group.classSessionId);
    assert.ok(lesson?.type === 'GROUP');
    assert.equal(lesson.bookedCount, occupied);
    assert.deepEqual(lesson.attendees.map(person => person.childName), confirmed ? ['陈同学'] : []);
  }
  await check(1, false);
  for (const booking of [groupBooking]) {
    assert.equal((await app.inject({ method: 'POST', headers: admin, url: '/api/admin/bookings/' + booking.id + '/approve' })).statusCode, 204);
  }
  await check(1, true);
  for (const booking of [groupBooking]) {
    assert.equal((await app.inject({ method: 'DELETE', headers: admin, url: '/api/admin/bookings/' + booking.id })).statusCode, 204);
  }
  await check(0, false);
});

test('删除单节周期团课会在一次事务中全退已扣积分、释放预留，重试或补排不会重复处理', async context => {
  const { app, db } = fixture(context);
  const admin = await adminSession(app);
  const parent = await login(app);
  const other = await login(app, 'other-parent');
  const plan = { classKind:'SMALL',title: '测试周期课', venue: '训练场地', date, coachId: 'li', weekdays: [2],
    startMinutes: [540], startMinute: 540, duration: 30, capacity: 4, points: 12, requestKey: 'weekly' };
  assert.equal((await app.inject({ method: 'POST', url: '/api/admin/classes', headers: admin, payload: plan })).statusCode, 200);
  const classes = async () => (await app.inject({ url: '/api/admin/schedule?date=' + date, headers: admin })).json<ManagedLesson[]>();
  const lesson = (await classes()).find(row => row.title === plan.title)!;
  const selection = { type: 'GROUP', classSessionId: lesson.id } as const;
  const pending = await book(app, parent, selection, 'held');
  assert.equal(pending.statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: '/api/admin/bookings', headers: admin,
    payload: { ...selection, userId: 'other-parent', requestKey: 'paid' } })).statusCode, 200);
  assert.equal((await account(app, other)).small.available,1170);
  const del = (bookedCount: number, headers = admin) => app.inject({ method: 'DELETE', url: '/api/admin/schedule/GROUP/' + lesson.id,
    headers, payload: { startsAt: lesson.startsAt, bookedCount } });
  assert.ok([401, 403].includes((await del(2, parent)).statusCode));
  assert.equal((await del(1)).statusCode, 409);
  assert.equal((await account(app, parent)).small.held,30);
  for (let attempt = 0; attempt < 2; attempt++) assert.equal((await del(2)).statusCode, 204);
  assert.equal((await account(app, other)).small.remaining, 1200);
  assert.equal((await account(app, parent)).small.held, 0);
  assert.equal((await account(app, parent)).small.remaining, 1200);
  assert.deepEqual(db.prepare("SELECT delta FROM hour_entries WHERE kind = 'RELEASE'").all().map(row => row.delta), [0,0]);
  for (const headers of [parent, other]) {
    const bookings = (await app.inject({ url: '/api/me/bookings', headers })).json<Booking[]>();
    assert.deepEqual(bookings.map(row => [row.status, row.refundPoints]), [['CANCELLED', 30]]);
  }
  assert.ok(!(await classes()).some(row => row.id === lesson.id));
  assert.equal((await book(app, parent, selection, 'late')).statusCode, 404);
  const nextWeek = (await app.inject({ url: '/api/admin/schedule?date=' + addDays(date, 7), headers: admin })).json<ManagedLesson[]>();
  assert.equal(nextWeek.filter(row => row.title === plan.title).length, 1);
});

test('两端同时审核时，拒绝操作不会取消已被另一端确认的预约', async context => {
  const { app } = fixture(context);
  const parent = await login(app);
  const admin = await adminSession(app);
  const reservation = await book(app, parent, { ...group, classSessionId: addDays(date, 1) + '-strength' }, 'review-race');
  assert.equal(reservation.statusCode, 200);
  const path = '/api/admin/bookings/' + reservation.json<Booking>().id;
  assert.equal((await app.inject({ method: 'POST', url: path + '/approve', headers: admin })).statusCode, 204);
  assert.equal((await app.inject({ method: 'POST', url: path + '/reject', headers: admin })).statusCode, 409);
  const history = await app.inject({ url: '/api/me/bookings', headers: parent });
  assert.equal(history.json<Booking[]>()[0].status, 'CONFIRMED');
});



test('多个请求争抢最后一个团课名额，仅一笔可以预留', async context => {
  const { app, db } = fixture(context);
  db.prepare('UPDATE class_sessions SET capacity = 1 WHERE id = ?').run(group.classSessionId);
  const parents = await Promise.all([login(app), login(app, 'other-parent')]);
  const responses = await Promise.all(Array.from({ length: 20 }, (_, i) => book(app, parents[i % 2], group, 'race-' + i)));
  assert.equal(responses.filter(result => result.statusCode === 200).length, 1);
  for (const result of responses.filter(result => result.statusCode !== 200)) {
    assert.ok(['FULL', 'ALREADY_BOOKED'].includes(result.json().code));
  }
  const accounts = await Promise.all(parents.map(parent => account(app, parent)));
  assert.equal(accounts.reduce((total, row) => total + row.small.remaining, 0), 2400);
  assert.equal(accounts.reduce((total, row) => total + row.small.held, 0), 60);
  const schedule = (await app.inject({ url: '/api/schedule', headers: parents[0] })).json<Schedule>();
  assert.equal(schedule.courses.find(course => course.id === group.classSessionId)?.bookedCount, 1);
  assert.equal(schedule.today, date);
  assert.equal(schedule.lastDate, '2031-01-29');
});







test('权益不足不会留下预约，账户读取按家长与队员隔离',async context=>{
  const {app,db}=fixture(context);
  const parent=await login(app), other=await login(app,'other-parent');
  db.prepare("INSERT INTO hour_entries(player_id,source,year,kind,delta,minutes,reason,created_at) VALUES ('parent','SMALL',0,'ADJUST',-1200,1200,'独立测试库调减',?)").run(new Date().toISOString());
  assert.equal((await book(app,parent,group,'empty')).json().code,'INSUFFICIENT_HOURS');
  assert.equal((await account(app,parent)).small.held,0);
  assert.equal((await account(app,other)).small.available,1200);
  assert.equal((await app.inject({url:'/api/me/account',headers:{...other,'x-player-id':'parent'}})).statusCode,403);
  assert.equal(db.prepare('SELECT count(*) AS n FROM bookings').get()?.n,0);
});

test('注册退回、重新提交和重复审核保持同一申请版本及预约资格', async context => {
  const { app, db } = fixture(context);
  const parent = await login(app, 'new-parent');
  const admin = await adminSession(app);
  const url = '/api/me/registration';
  const reviewUrl = '/api/admin/registrations/new-parent/review';
  const child = { name: '小禾', birthMonth: '2016-08', gender: 'MALE' };
  const contact = { name: '林女士', phone: '13800000021' };
  const submit = (payload: object) => app.inject({ method: 'PUT', url, headers: parent, payload });
  const review = (payload: object) => app.inject({ method: 'POST', url: reviewUrl, headers: admin, payload });
  const search = async (status: string) => (await app.inject({ url: '/api/admin/parents?q=' + encodeURIComponent(child.name) + '&status=' + status, headers: admin })).json();
  assert.equal((await app.inject({ url: '/api/admin/registrations', headers: parent })).statusCode, 401);
  assert.equal((await app.inject({ method: 'PUT', url, payload: { child } })).statusCode, 401);
  assert.deepEqual((await app.inject({ url, headers: parent })).json(), { registration: null, draft: { child: null, contact: null } });
  assert.equal((await app.inject({ url: '/api/me/contact', method: 'PUT', headers: parent, payload: contact })).statusCode, 200);
  assert.deepEqual((await app.inject({ url, headers: parent })).json().draft.contact, contact);
  const directory = async (profile: string) => (await app.inject({
    url: '/api/admin/parents?profile=' + profile + (profile === 'missing' ? '' : '&q=007'), headers: admin
  })).json<{ id: string }[]>().map(row => row.id);
  assert.deepEqual(await directory('submitted'), []);
  assert.deepEqual(await directory('missing'), ['new-parent']);
  for (const jerseyNumber of ['12345', 'A7', -1]) {
    assert.equal((await submit({ child: { ...child, jerseyNumber } })).statusCode, 400);
  }
  const draft = { child: { ...child, jerseyNumber: '007' }, contact };
  const pending = (await submit(draft)).json<Registration>();
  assert.equal(pending.status, 'PENDING');
  assert.equal(pending.child.jerseyNumber, '007');
  assert.deepEqual(await directory('submitted'), ['new-parent']);
  assert.deepEqual(await directory('missing'), []);
  assert.equal((await submit(draft)).json().revision, pending.revision);
  assert.equal((await search('APPROVED')).length, 0);
  assert.equal((await search('PENDING'))[0].hours.small.held,0);
  for (const selection of [group, privateTraining(1050, 1110)]) {
    assert.equal((await app.inject({ method: 'POST', url: '/api/bookings/quote', headers: parent, payload: selection })).json().code, 'REGISTRATION_REQUIRED');
    assert.equal((await book(app, parent, selection, 'needs-review')).json().code, 'REGISTRATION_REQUIRED');
  }
  const returned = { decision: 'RETURN', reason: '请核对出生年月', revision: pending.revision };
  assert.equal((await review({ ...returned, reason: ' ' })).statusCode, 400);
  const firstReview = (await review(returned)).json<Registration>();
  assert.equal(firstReview.reason, returned.reason);
  assert.deepEqual(await directory('submitted'), []);
  assert.deepEqual(await search(''), []);
  assert.equal((await search('RETURNED'))[0].id, 'new-parent');
  assert.equal((await review(returned)).json().revision, firstReview.revision);
  assert.equal((await review({ decision: 'APPROVE', revision: pending.revision })).statusCode, 409);
  assert.equal((await submit({ ...draft, revision: pending.revision })).statusCode, 409);
  const correction = { ...draft, child: { ...child, birthMonth: '2016-09', jerseyNumber: '' }, revision: firstReview.revision };
  const updated = (await submit(correction)).json<Registration>();
  assert.equal(updated.status, 'PENDING');
  assert.equal(updated.child.jerseyNumber, undefined);
  assert.notEqual(updated.revision, pending.revision);
  assert.equal((await review(returned)).statusCode, 409);
  const approved = (await review({ decision: 'APPROVE', revision: updated.revision })).json<Registration>();
  assert.equal(approved.child.birthMonth, '2016-09');
  const jerseyUrl = '/api/admin/parents/new-parent/jersey';
  assert.equal((await app.inject({ method: 'PUT', url: jerseyUrl, headers: admin, payload: { number: '09' } })).statusCode, 204);
  const existing = { child: { ...child, birthMonth: '2016-09' }, revision: approved.revision };
  assert.equal((await submit(existing)).json().child.jerseyNumber, '09');
  assert.equal((await submit({ ...existing, child: { ...existing.child, jerseyNumber: '12' } })).statusCode, 403);
  assert.equal((await search('APPROVED'))[0].registrationStatus, 'APPROVED');
  db.prepare("INSERT INTO hour_entries(player_id,source,year,kind,delta,minutes,reason,created_at) VALUES ('new-parent','SMALL',0,'CREDIT',60,60,'注册后充值',?)").run(now().toISOString());
  assert.equal((await book(app, parent, group, 'approved')).statusCode, 200);
  assert.equal((await search('APPROVED'))[0].hours.small.held,60);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE entity_id = 'new-parent' AND action LIKE 'REGISTRATION_%'").get()?.n, 4);
});

test('升级 1.1.0 保留原有完整队员的预约资格', async context => {
  const directory = mkdtempSync(join(tmpdir(), 'wbc-registration-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'old.sqlite');
  const previous = legacyDatabase(path);
  previous.exec(`
    DROP TABLE registrations;
    ALTER TABLE coaches DROP COLUMN introduction;
    ALTER TABLE class_sessions DROP COLUMN training_plan;
    ALTER TABLE class_templates DROP COLUMN training_plan;
    ALTER TABLE children DROP COLUMN jersey_number;
    ALTER TABLE ledger DROP COLUMN training_title;
    ALTER TABLE ledger DROP COLUMN training_start;
    ALTER TABLE wechat_accounts DROP COLUMN is_parent;
    DROP VIEW class_coach_assignments;
    DROP VIEW template_coach_assignments;
    DROP TABLE class_extra_coaches;
    DROP TABLE template_extra_coaches;
    ALTER TABLE bookings DROP COLUMN group_coach_names;
    ALTER TABLE coaches DROP COLUMN points_90;
    ALTER TABLE coaches DROP COLUMN points_120;
    ALTER TABLE class_sessions DROP COLUMN deleted_at;
    PRAGMA user_version = 10;
    INSERT INTO users VALUES ('legacy'), ('incomplete');
    INSERT INTO children (guardian_id,name,birth_month,gender) VALUES ('legacy','队员','2015-06','MALE'),('incomplete','待补全',NULL,NULL);
  `);
  previous.close();
  const upgraded = openDatabase(path);
  try {
    assert.deepEqual([...upgraded.prepare('SELECT player_id, status FROM registrations').all()].map(row => ({ ...row })),
      [{ player_id: 'legacy', status: 'APPROVED' }]);
  } finally { upgraded.close(); }
});

test('上海日期滚动后补齐第 30 天，已开课或停开的班次无法预约', async context => {
  let current = now();
  const { app, db } = fixture(context, ':memory:', () => current);
  const parent = await login(app);
  db.prepare("UPDATE class_sessions SET status = 'CLOSED' WHERE id = ?").run(group.classSessionId);
  assert.equal((await book(app, parent, group, 'closed')).statusCode, 404);
  current = new Date(dateAt(date, 1140));
  const resumed = await login(app);
  assert.equal((await book(app, resumed, { type: 'GROUP', classSessionId: date + '-stability' }, 'started')).json().code, 'OUTSIDE_BOOKING_WINDOW');
  current = new Date(dateAt('2031-01-01'));
  const schedule = (await app.inject({ url: '/api/schedule', headers: resumed })).json<Schedule>();
  assert.equal(schedule.today, '2031-01-01');
  assert.equal(schedule.lastDate, '2031-01-30');
  assert.equal(schedule.courses.length, 60);
  assert.ok(schedule.courses.some(course => course.id === '2031-01-30-strength'));
  const week = (await app.inject({ url: '/api/schedule?view=week', headers: resumed })).json<Schedule>();
  assert.ok(week.courses.some(course => course.id === date + '-stability'));
  assert.ok(!week.courses.some(course => course.id === group.classSessionId));
  assert.equal(week.lastDate, schedule.lastDate);
});

test('待确认的申请到开课时释放预留积分，之后不能确认或扣分', async context => {
  let current = now();
  const { app } = fixture(context, ':memory:', () => current);
  const parent = await login(app);
  const admin = await adminSession(app);
  const booking = (await book(app, parent, group, 'expires')).json<Booking>();
  assert.equal(booking.status, 'PENDING');
  assert.equal((await account(app, parent)).small.held,60);
  assert.equal((await app.inject({ url: '/api/admin/overview', headers: admin })).json().pending, 1);
  current = new Date(dateAt(date, 600));
  assert.equal((await app.inject({ url: '/api/admin/overview', headers: admin })).json().pending, 0);
  assert.equal((await app.inject({
    method: 'POST', url: '/api/admin/bookings/' + booking.id + '/approve', headers: admin
  })).json().code, 'TOO_LATE');
  const result = await account(app, parent);
  assert.equal(result.small.held, 0);
  assert.equal(result.small.used,0);
});

test('生产模式开放公开课表，角色课表需要登录，不注册演示入口或生成种子数据', async context => {
  let current = now();
  const db = openDatabase(':memory:');
  const app = createApp(db, () => current, { demo: false });
  context.after(() => app.close());
  for (const [url, payload] of [
    ['/api/dev/session', { profile: 'parent' }],
    ['/api/dev/coach-session', { profile: 'coach-li' }],
    ['/api/admin/session', { password: 'wbc-demo-2026' }]
  ] as const) {
    assert.equal((await app.inject({ method: 'POST', url, payload })).statusCode, 404);
  }
  assert.equal((await app.inject({ url: '/api/dev/coach-profiles' })).statusCode, 404);
  const publicSchedule = await app.inject({ url: '/api/public/schedule' });
  assert.equal(publicSchedule.statusCode, 200);
  assert.deepEqual(publicSchedule.json(), { today: date, lastDate: '2031-01-05', courses: [] });
  for (const url of ['/api/schedule', '/api/admin/overview', '/api/coach/me/schedule']) {
    assert.equal((await app.inject({ url })).statusCode, 401);
  }
  current = new Date(dateAt('2031-01-01'));
  const health = await app.inject({ url: '/health' });
  assert.equal(health.statusCode, 200);
  assert.deepEqual(health.json(), { status: 'ok' });
  for (const table of ['users', 'coaches', 'class_sessions', 'ledger']) {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ' + table).get()?.n, 0);
  }
});



test('公告跨管理端共享，按家长显式已读，内容变更后重新提醒，分页及重试有效',async context=>{
  const {app}=fixture(context);
  const admin=await adminSession(app), parent=await login(app), other=await login(app,'other-parent');
  const webLogin=await app.inject({method:'POST',url:'/wbctraining/admin/api/session',payload:{password:process.env.WBC_ADMIN_PASSWORD??'wbc-demo-2026'}});
  const web={authorization:'Bearer '+webLogin.json().token};
  const payload={title:'训练场地调整',body:'请到 3 号道集合。',requestKey:'notice-test'};
  assert.equal((await app.inject({url:'/api/me/announcements'})).statusCode,401);
  assert.equal((await app.inject({method:'POST',url:'/api/admin/announcements',headers:parent,payload})).statusCode,401);
  const publish=()=>app.inject({method:'POST',url:'/wbctraining/admin/api/announcements',headers:web,payload});
  const {id}= (await publish()).json();
  assert.equal((await publish()).json().id,id);
  const unread=async(headers:typeof parent)=>(await app.inject({url:'/api/me/announcements/unread',headers})).json().unread;
  const list=async(headers:typeof parent)=>(await app.inject({url:'/api/me/announcements',headers})).json().rows;
  assert.equal((await list(parent))[0].isRead,0);
  assert.equal((await unread(parent)).id,id);
  const mark=()=>app.inject({method:'PUT',url:'/api/me/announcements/'+id+'/read',headers:parent,payload:{revision:1}});
  assert.equal((await mark()).json().unread,null);
  assert.equal((await mark()).statusCode,200);
  assert.equal((await list(parent))[0].isRead,1);
  assert.equal((await unread(other)).id,id);
  const change=(data:object)=>app.inject({method:'PUT',url:'/api/admin/announcements/'+id,headers:admin,payload:data});
  assert.equal((await change({...payload,body:'改到 5 号道。',requestKey:'edit',revision:1})).statusCode,200);
  assert.equal((await unread(parent)).body,'改到 5 号道。');
  assert.equal((await mark()).statusCode,409);
  assert.equal((await change({withdraw:true,requestKey:'withdraw',revision:2})).statusCode,200);
  assert.deepEqual(await list(parent),[]);
  assert.equal((await app.inject({url:'/wbctraining/admin/api/announcements',headers:web})).json().rows[0].published,0);
  for(let i=0;i<22;i++) await app.inject({url:'/api/admin/announcements',method:'POST',headers:admin,payload:{...payload,requestKey:'more-'+i}});
  const page=(await app.inject({url:'/api/me/announcements',headers:parent})).json();
  assert.equal(page.rows.length,20);
  const rest=(await app.inject({url:'/api/me/announcements?before='+page.next,headers:parent})).json();
  assert.equal(rest.rows.length,2);assert.equal(rest.next,null);
});

test('历史周保留原计划与确认名单，历史班次只读', async context => {
  let clock = now();
  const { app, db } = fixture(context, ':memory:', () => clock);
  const parent = await login(app);
  const admin = await adminSession(app);
  const confirmed = (await book(app, parent, group, 'history-confirmed')).json().id;
  await app.inject({ method: 'POST', url: '/api/admin/bookings/' + confirmed + '/approve', headers: admin });
  const pending = (await book(app, await login(app, 'other-parent'), group, 'history-pending')).json().id;
  db.prepare('UPDATE class_sessions SET training_plan=? WHERE id=?').run('历史传接球计划', group.classSessionId);

  clock = new Date(dateAt(addDays(date, 15)));
  const headers = await login(app);
  const staff = await adminSession(app);
  const closedId = date + '-stability';
  db.prepare("UPDATE class_sessions SET status='CLOSED' WHERE id=?").run(closedId);
  const memberWeek = (await app.inject({ url: '/api/schedule?week=' + date, headers })).json<Schedule>();
  assert.equal(memberWeek.courses.find(row => row.id === closedId)?.status, 'CLOSED');
  assert.ok(memberWeek.courses.every(row => row.startsAt < dateAt('2031-01-06')));
  assert.equal(memberWeek.courses.find(row => row.id === group.classSessionId)?.trainingPlan, '历史传接球计划');
  const publicWeek = await app.inject({ url: '/api/public/schedule?week=' + date });
  assert.deepEqual(publicWeek.json(), (await app.inject({ url: '/api/public/schedule' })).json());
  assert.ok(!publicWeek.json<PublicSchedule>().courses.some(row => row.id === group.classSessionId));
  assert.doesNotMatch(publicWeek.body, /trainingPlan|attendees|陈同学/);

  const roster = (await app.inject({ url: '/api/admin/classes?date=' + date, headers: staff })).json();
  assert.deepEqual(roster.find((row: {id: string}) => row.id === group.classSessionId).attendees.map((row: {childName: string}) => row.childName), ['陈同学']);
  const coach = await app.inject({ method:'POST', url:'/api/dev/coach-session', payload:{profile:'coach-li'} });
  const lesson = (await app.inject({ url:'/api/coach/me/schedule?period=week&date=' + date,
    headers:{authorization:'Bearer ' + coach.json().token} })).json().lessons.find((row: {id:string}) => row.id === group.classSessionId);
  assert.equal(lesson.trainingPlan, '历史传接球计划');
  assert.deepEqual(lesson.childNames, ['陈同学']);

  assert.equal((await book(app, headers, group, 'too-late')).statusCode, 409);
  for (const [method, url] of [
    ['DELETE', '/api/admin/bookings/' + confirmed], ['POST', '/api/admin/bookings/' + pending + '/reject']
  ] as const) assert.equal((await app.inject({ method, url, headers: staff })).statusCode, 409);
});

test('排课区间的查询与导出共用含首尾日期的范围，预览分页且保留零预约、停开班次', async context => {
  const { app, db } = fixture(context);
  const headers = await adminSession(app);
  db.prepare("UPDATE class_sessions SET status='CLOSED' WHERE id=?").run(group.classSessionId);
  const url = '/api/admin/exports/schedule?from=' + date + '&to=2031-01-10&format=';
  const first = (await app.inject({ url: url + 'preview', headers })).json();
  const last = (await app.inject({ url: url + 'preview&offset=20', headers })).json();
  assert.equal(first.rows.length, 20);
  assert.equal(first.hasNext, true);
  assert.equal(last.rows.length, 2);
  assert.equal(last.hasNext, false);
  assert.deepEqual(first.rows[0].slice(-2), ['0', '已停开']);
  assert.equal(last.rows[1][0], '2031-01-10');
  const csv = await app.inject({ url: url + 'csv', headers });
  assert.equal(csv.body.trim().split('\r\n').length, 23);
  assert.ok(!csv.body.includes('2031-01-11'));
  assert.equal((await app.inject({ url: url + 'pdf', headers })).rawPayload.subarray(0,4).toString(), '%PDF');
  for (const invalid of ['from=2031-01-01&to=2030-12-31', 'from=2030-02-30&to=2030-03-01', 'from=2030-12-31']) {
    assert.equal((await app.inject({ url:'/api/admin/exports/schedule?format=csv&' + invalid, headers })).statusCode, 400);
  }
  assert.equal((await app.inject({ url: url + 'preview' })).statusCode, 401);
});

test('两个管理端共用队员资料，保留原审核状态，冲突时不覆盖姓名或背号', async context => {
  const {app,db} = fixture(context);
  const parent = await login(app);
  const mini = await adminSession(app);
  const session = await app.inject({method:'POST',url:'/wbctraining/admin/api/session',payload:{password:process.env.WBC_ADMIN_PASSWORD || 'wbc-demo-2026'}});
  const web = {authorization:'Bearer '+session.json().token};
  const miniPath='/api/admin/parents/parent/profile';
  const webPath='/wbctraining/admin/api/parents/parent/profile';
  const original = {name:'陈同学',birthMonth:'2016-08',gender:'MALE',jerseyNumber:null};
  const child = {name:'资料测试甲',birthMonth:'2017-01',gender:'FEMALE',jerseyNumber:'007'};
  const payload = {previous:original,child};
  const snapshots = () => ['players','bookings','parent_players','hour_entries','ledger'].map(table=>db.prepare('SELECT * FROM '+table+' ORDER BY rowid').all());
  const before=snapshots();
  const read = async () => (await app.inject({url:'/api/me/registration',headers:parent})).json().registration;
  const prior = await read();
  for (const headers of [{},parent])
    assert.equal((await app.inject({method:'PUT',url:miniPath,headers,payload})).statusCode,401);
  for (const bad of [{name:' '},{birthMonth:'2099-12'},{birthMonth:'2017-13'},{gender:'X'},{jerseyNumber:'00000'}])
    assert.equal((await app.inject({method:'PUT',url:miniPath,headers:mini,payload:{...payload,child:{...child,...bad}}})).statusCode,400);
  assert.equal((await app.inject({method:'PUT',url:'/api/admin/parents/missing/profile',headers:mini,payload})).statusCode,404);
  assert.deepEqual((await app.inject({method:'PUT',url:webPath,headers:web,payload})).json(),child);
  assert.equal((await app.inject({method:'PUT',url:webPath,headers:web,payload})).statusCode,200);
  assert.equal(db.prepare("SELECT count(*) AS n FROM audit_logs WHERE action='PLAYER_PROFILE_UPDATED' AND actor='web-admin'").get()?.n,1);
  const readBack = await read();
  assert.equal(readBack.status,'APPROVED');
  assert.equal(readBack.reviewedAt,prior.reviewedAt);
  assert.notEqual(readBack.revision,prior.revision);
  assert.deepEqual(readBack.child,child);
  assert.equal((await app.inject({method:'PUT',url:'/api/me/registration',headers:parent,payload:{child:{...original,jerseyNumber:''},revision:prior.revision}})).statusCode,409);
  assert.equal((await app.inject({method:'PUT',url:miniPath,headers:mini,payload:{...payload,child:{...child,name:'旧页面修改'}}})).json().code,'PLAYER_PROFILE_CHANGED');
  const second={...child,name:'资料测试乙',jerseyNumber:''};
  assert.equal((await app.inject({method:'PUT',url:miniPath,headers:mini,payload:{child:second,previous:child}})).statusCode,200);
  const list=await app.inject({url:'/wbctraining/admin/api/parents?q='+encodeURIComponent(second.name),headers:web});
  assert.deepEqual(list.json().map((p:{id:string;jerseyNumber:string|null})=>[p.id,p.jerseyNumber]),[['parent',null]]);
  assert.deepEqual(snapshots(),before);
});

test('管理员能更正待审核的档案，退回后只读，旧审核页不能批准新资料',async context=>{
  const {app}=fixture(context), parent=await login(app,'new-parent'), admin=await adminSession(app);
  const child={name:'待审测试',birthMonth:'2018-01',gender:'MALE',jerseyNumber:''};
  const submit=await app.inject({method:'PUT',url:'/api/me/registration',headers:parent,payload:{child}});
  const revision=submit.json().revision;
  const edit=(oldName:string,newName:string)=>app.inject({method:'PUT',url:'/api/admin/parents/new-parent/profile',headers:admin,
    payload:{previous:{...child,name:oldName,jerseyNumber:null},child:{...child,name:newName}}});
  assert.equal((await edit(child.name,'更正后')).statusCode,200);
  const review=(decision:string,rev:string)=>app.inject({method:'POST',url:'/api/admin/registrations/new-parent/review',headers:admin,payload:{decision,revision:rev,reason:'请补充资料'}});
  assert.equal((await review('APPROVE',revision)).statusCode,409);
  const current=async()=>(await app.inject({url:'/api/me/registration',headers:parent})).json().registration;
  assert.equal((await current()).status,'PENDING');
  assert.equal((await review('RETURN',(await current()).revision)).statusCode,200);
  assert.equal((await edit('更正后','二次更正')).json().code,'PLAYER_RETURNED');
  assert.equal((await current()).child.name,'更正后');
  assert.equal((await current()).status,'RETURNED');
  assert.equal((await current()).reason,'请补充资料');
});

test('家长详细课表以已获批关联和队员审核为准；旧版本、历史周和切换队员均执行相同规则', async context => {
  const { app, db } = fixture(context);
  const headers = await login(app, 'new-parent');
  const publicWeek = (await app.inject({ url: '/api/public/schedule' })).json<PublicSchedule>();
  const full = '/api/schedule?week=2031-01-06';
  const current = () => app.inject({ url: full + '&fallback=public', headers });
  async function guest() {
    for (const url of ['/api/schedule','/api/schedule?view=week',full,'/api/schedule?week=2030-12-02']) {
      const response = await app.inject({ url, headers });
      assert.equal(response.statusCode,403);
      assert.equal(response.json().code,'VERIFIED_FAMILY_REQUIRED');
      assert.equal(response.headers['cache-control'],'private, no-store');
    }
    for (const week of ['2030-12-02','2030-12-31','2031-01-06']) {
      const response = await app.inject({ url:'/api/schedule?week='+week+'&fallback=public', headers:{...headers,'x-player-id':'other-parent'} });
      assert.equal(response.statusCode,200);
      assert.deepEqual(response.json(), {access:'PUBLIC', ...publicWeek});
    }
  }
  await guest();
  db.prepare("INSERT INTO parent_players VALUES('new-parent','parent','LINK','PENDING','r',?)").run(now().toISOString());
  await guest();
  const link = db.prepare("UPDATE parent_players SET status=? WHERE parent_id='new-parent' AND player_id='parent'");
  const registration = db.prepare("UPDATE registrations SET status=? WHERE player_id='parent'");
  link.run('RETURNED'); await guest();
  link.run('APPROVED');
  registration.run('PENDING'); await guest();
  registration.run('RETURNED'); await guest();
  registration.run('APPROVED');
  db.prepare("INSERT INTO parent_players VALUES('new-parent','other-parent','LINK','PENDING','r',?)").run(now().toISOString());
  const allowed = (await current()).json();
  assert.equal(allowed.access,'MEMBER');
  assert.ok(allowed.courses.length && allowed.courses.every((row: { trainingPlan?: string; startsAt: string }) =>
    row.trainingPlan !== undefined && row.startsAt >= dateAt('2031-01-06')));
  const creator = await login(app);
  assert.equal((await app.inject({ url:full+'&fallback=public',headers:creator })).json().access,'MEMBER');
  link.run('REMOVED'); await guest();
  assert.equal((await app.inject({ url:full+'&fallback=public' })).statusCode,401);
});
