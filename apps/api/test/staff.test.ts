import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { FastifyInstance } from 'fastify';
import type { CoachSchedule, ManagedBooking, ManagedClass, ManagedTemplate, Schedule } from '../../../packages/shared/contracts.js';
import { createApp } from '../src/app.ts';
import { openDatabase } from '../src/database.ts';
import { addDays, dateAt, weekday } from '../src/time.ts';

const today = '2030-12-31';
const now = () => new Date(dateAt(today, 480));
const credentials = { password: process.env.WBC_ADMIN_PASSWORD ?? 'wbc-demo-2026' };
const scheduleUrl = '/api/admin/classes?date=' + today;
const draft = {
  classKind:'SMALL',title: '基础协调训练', coachId: 'li', venue: '训练室 A', date: today, startMinute: 870,
  duration: 60, capacity: 2, points: 45
};

function fixture(context: TestContext, clock = now) {
  const db = openDatabase(':memory:');
  const app = createApp(db, clock);
  context.after(() => app.close());
  return { app, db };
}

async function session(app: FastifyInstance, staff = true) {
  const response = await app.inject({
    method: 'POST', url: staff ? '/api/admin/session' : '/api/dev/session',
    payload: staff ? credentials : { profile: 'parent' }
  });
  assert.equal(response.statusCode, 200);
  return { authorization: 'Bearer ' + response.json<{ token: string }>().token };
}

test('团课周查询按上海开课日期分组，跨年班次保留自己的日期和时长', async context => {
  const { app } = fixture(context);
  const headers = await session(app);
  const list = async (query: string) => (await app.inject({ url: '/api/admin/classes?' + query, headers })).json<ManagedClass[]>();
  const week = await list('date=2030-12-30&view=week');
  const nextDay = await list('date=2031-01-01');
  assert.ok(nextDay.length);
  assert.deepEqual(week.filter(row => row.date === '2031-01-01'), nextDay);
  assert.ok(week.some(row => row.date === '2031-01-05'));
  assert.ok(week.every(row => row.date >= '2030-12-30' && row.date <= '2031-01-05'));
});

test('预约周视图包含上海周一至周日的预约，跨年翻周不重复，待确认队列覆盖各周', async context => {
  const { app } = fixture(context, () => new Date(dateAt('2030-12-29', 480)));
  const parent = await session(app, false);
  const headers = await session(app);
  const days = ['2030-12-29', '2030-12-30', '2031-01-05', '2031-01-06'];
  const ids = [];
  for (const date of days) {
    const result = await app.inject({ method: 'POST', url: '/api/bookings', headers: parent,
      payload: { type: 'GROUP', classSessionId: date + '-strength', requestKey: date } });
    assert.equal(result.statusCode, 200);
    ids.push(result.json().id);
  }
  const list = async (query: string) => (await app.inject({ url: '/api/admin/bookings?' + query, headers }))
    .json<ManagedBooking[]>().map(row => row.id);
  assert.deepEqual(await list('view=week&date=2031-01-01'), ids.slice(1, 3));
  assert.deepEqual(await list('view=week&date=2031-01-06'), ids.slice(3));
  assert.deepEqual(await list('date=2030-12-30'), ids.slice(1, 2));
  assert.deepEqual(await list('pending=1'), ids);
});

test('管理会话验证密码，家长凭据无权访问或写入，退出后会话失效', async context => {
  const { app } = fixture(context);
  assert.equal((await app.inject({ method: 'POST', url: '/api/admin/session', payload: { password: 'x' } })).statusCode, 401);
  const parent = await session(app, false);
  assert.equal((await app.inject({ url: scheduleUrl })).statusCode, 401);
  assert.equal((await app.inject({ url: scheduleUrl, headers: parent })).statusCode, 401);
  assert.equal((await app.inject({
    method: 'POST', url: '/api/admin/accounts/parent/ledger', headers: parent, payload: { points: 100 }
  })).statusCode, 401);
  const admin = await session(app);
  assert.equal((await app.inject({ url: '/api/me/account', headers: admin })).statusCode, 401);
  assert.equal((await app.inject({ method: 'DELETE', url: '/api/admin/session', headers: admin, payload: {} })).statusCode, 204);
  assert.equal((await app.inject({ url: scheduleUrl, headers: admin })).statusCode, 401);
});

test('排课进入家长端，代约扣分与审计，已有预约的班次可改课、停开须先处理预约', async context => {
  const { app, db } = fixture(context);
  const admin = await session(app);
  const parent = await session(app, false);
  const create = { method: 'POST' as const, url: '/api/admin/classes', headers: admin, payload: { ...draft, requestKey: 'class' } };
  assert.equal((await app.inject(create)).statusCode, 200);
  assert.equal((await app.inject(create)).statusCode, 200);
  const classes = (await app.inject({ url: scheduleUrl, headers: admin })).json<ManagedClass[]>();
  const rows = classes.filter(row => row.title === draft.title);
  assert.equal(rows.length, 1);
  const id = rows[0].id;
  const classUrl = '/api/admin/class-sessions/' + id;
  const update = (data: object) => app.inject({
    method: 'PUT', url: classUrl, headers: admin, payload: { ...draft, status: 'PUBLISHED', ...data }
  });
  const select = { type: 'GROUP', userId: 'parent', classSessionId: id };
  const book = { method: 'POST' as const, url: '/api/admin/bookings', headers: admin, payload: { ...select, requestKey: 'book' } };
  assert.equal((await app.inject({ ...create, payload: { ...draft, requestKey: 'conflict', startMinute: 600 } })).json().code, 'SCHEDULE_CONFLICT');
  const quote = (await app.inject({ ...book, url: '/api/admin/bookings/quote', payload: select })).json<{ points: number; revision: string }>();
  assert.equal(quote.points, 60);
  assert.equal((await update({ duration: 90 })).statusCode, 204);
  assert.equal((await app.inject({ ...book, payload: { ...book.payload, expectedRevision: quote.revision } })).json().code, 'QUOTE_CHANGED');
  assert.equal((await app.inject({ url: '/api/me/account', headers: parent })).json().small.available,1200);
  assert.equal((await update({ duration: 60 })).statusCode, 204);
  const booking = (await app.inject({ ...book, payload: { ...book.payload, expectedRevision: quote.revision } })).json<{ id: string }>();
  assert.equal((await app.inject(book)).json().id, booking.id);
  assert.equal((await app.inject({ url: '/api/me/account', headers: parent })).json().small.available,1140);
  assert.equal((await update({ status: 'CLOSED' })).json().code, 'CLASS_HAS_BOOKINGS');
  assert.equal((await update({ startMinute: 930 })).statusCode, 204);
  assert.equal((await update({ capacity: 1 })).statusCode, 204);
  const attendee = (await app.inject({ url: scheduleUrl, headers: admin })).json<ManagedClass[]>().find(row => row.id === id);
  assert.deepEqual(attendee?.attendees, [{ userId: 'parent', childName: '陈同学',annual:0 }]);

  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal((await app.inject({
      method: 'DELETE', url: '/api/admin/bookings/' + booking.id, headers: admin, payload: {}
    })).statusCode, 204);
  }
  const list = (await app.inject({ url: '/api/admin/bookings?date=' + today, headers: admin })).json<ManagedBooking[]>();
  assert.equal(list[0].status, 'CANCELLED');
  assert.ok(list[0].staffCreated && list[0].staffCancelled);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM audit_logs WHERE entity_id = ?').get(booking.id)?.n, 2);
  assert.equal((await update({ status: 'CLOSED' })).statusCode, 204);
  const parentSchedule = (await app.inject({ url: '/api/schedule', headers: parent })).json<{ courses: { id: string }[] }>();
  assert.ok(!parentSchedule.courses.some(row => row.id === id));
  assert.ok(parentSchedule.courses.some(row => row.id === today + '-strength'));
});

test('有预约的班次保护班型、时间和开课年度，未改变权益时允许同年度改期',async context=>{
  const {app}=fixture(context);const admin=await session(app),parent=await session(app,false);
  const id=today+'-stability';
  assert.equal((await app.inject({method:'POST',url:'/api/bookings',headers:parent,payload:{type:'GROUP',classSessionId:id,requestKey:'hold'}})).statusCode,200);
  const revise=(fields:object)=>app.inject({method:'PUT',url:'/api/admin/class-sessions/'+id,headers:admin,payload:{...draft,classKind:'LARGE',status:'PUBLISHED',...fields}});
  for(const fields of [{duration:90},{classKind:'SMALL'},{date:addDays(today,1)}])assert.equal((await revise(fields)).json().code,'BOOKED_TERMS');
  assert.equal((await revise({startMinute:900})).statusCode,204);
  assert.equal((await app.inject({url:'/api/me/bookings',headers:parent})).json()[0].startsAt,dateAt(today,900));
});

test('团课共享名额和两位教练的课表，并检查每位教练的排课、私教和请假冲突', async context => {
  const { app } = fixture(context);
  const admin = await session(app);
  const parent = await session(app, false);
  const create = (data: object, key: string) => app.inject({ method: 'POST', url: '/api/admin/classes',
    headers: admin, payload: { ...draft, ...data, requestKey: key } });
  const team = ['li', 'wang'];
  const type = await app.inject({ method: 'POST', url: '/api/admin/course-types', headers: admin,
    payload: { name: '每位教练两人', maxStudents: 2, refundPercent: 0, requestKey: 'ratio' } });
  assert.equal(type.statusCode, 200);
  const typed = { coachIds: team, courseTypeId: type.json().id };
  assert.equal((await create({ ...typed, capacity: 5 }, 'over-limit')).json().code, 'COURSE_TYPE_CAPACITY');
  // At 19:00 only the second coach has a class.
  assert.equal((await create({ coachIds: team, startMinute: 1140 }, 'conflict')).json().code, 'SCHEDULE_CONFLICT');
  assert.equal((await create({ coachIds: [] }, 'empty')).statusCode, 400);
  assert.equal((await create({ ...typed, capacity: 4 }, 'paired')).statusCode, 200);
  const list = async () => (await app.inject({ url: scheduleUrl, headers: admin })).json<ManagedClass[]>();
  const group = (await list()).find(row => row.title === draft.title)!;
  assert.deepEqual(group.coachIds, team);
  assert.equal(group.coachName, '李晨、王悦');
  for (const path of ['/api/public/schedule', '/api/schedule']) {
    const result = await app.inject({ url: path, ...(path === '/api/schedule' ? { headers: parent } : {}) });
    const rows = result.json<Schedule>().courses.filter(row => row.id === group.id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].coachName, group.coachName);
    if (path === '/api/public/schedule') assert.equal(rows[0].bookedCount,0);
  }
  assert.equal((await create({ coachId: 'wang' }, 'double-book')).json().code, 'SCHEDULE_CONFLICT');
  const url = '/api/admin/class-sessions/' + group.id;
  const edit = (fields: object) => app.inject({ method: 'PUT', url, headers: admin,
    payload: { ...draft, status: 'PUBLISHED', ...fields } });
  assert.equal((await edit({ capacity: 3 })).statusCode, 204);
  assert.deepEqual((await list()).find(row => row.id === group.id)?.coachIds, team);

  const booked = await app.inject({ method: 'POST', url: '/api/admin/bookings', headers: admin,
    payload: { type: 'GROUP', userId: 'parent', classSessionId: group.id, requestKey: 'paired-book' } });
  assert.equal(booked.statusCode, 200);
  assert.equal(booked.json().coachName, group.coachName);

  assert.equal((await list()).find(row => row.id === group.id)?.bookedCount, 1);
  for (const id of team) {
    const login = await app.inject({ method: 'POST', url: '/api/dev/coach-session', payload: { profile: 'coach-' + id } });
    const headers = { authorization: 'Bearer ' + login.json().token };
    const schedule = (await app.inject({ url: '/api/coach/me/schedule', headers })).json<CoachSchedule>();
    const lessons = schedule.lessons.filter(row => row.id === group.id);
    assert.equal(lessons.length, 1);
    assert.deepEqual(lessons[0].childNames, ['陈同学']);
  }
  const bookingUrl = '/api/admin/bookings/' + booked.json().id;
  assert.equal((await app.inject({ method: 'DELETE', url: bookingUrl, headers: admin })).statusCode, 204);
  assert.equal((await edit({ coachIds: ['li'], capacity: 2 })).statusCode, 204);
  const history = (await app.inject({ url: '/api/me/bookings', headers: parent })).json<ManagedBooking[]>();
  assert.equal(history.find(row => row.id === booked.json().id)?.coachName, '李晨、王悦');
});

test('周期团课保留教练顺序，编辑模板后跨月补排采用新的名单', async context => {
  let current = now();
  const { app } = fixture(context, () => current);
  const headers = await session(app);
  const plan = { ...draft, weekdays: [0, 1, 2, 3, 4, 5, 6], startMinutes: [870], coachId: 'wang', coachIds: ['wang', 'li'] };
  const created = await app.inject({ method: 'POST', url: '/api/admin/classes', headers,
    payload: { ...plan, requestKey: 'paired-series' } });
  assert.equal(created.statusCode, 200);
  const templates = (await app.inject({ url: '/api/admin/class-templates', headers })).json<ManagedTemplate[]>();
  assert.deepEqual(templates[0].coachIds, plan.coachIds);
  const rows = async (date: string, auth = headers) => (await app.inject({ url: '/api/admin/classes?date=' + date,
    headers: auth })).json<ManagedClass[]>().filter(row => row.title === draft.title);
  assert.deepEqual((await rows(today))[0].coachIds, plan.coachIds);
  const revised = await app.inject({ method: 'PUT', url: '/api/admin/class-templates/' + templates[0].id, headers,
    payload: { ...plan, coachIds: ['wang'], enabled: true, requestKey: 'one-coach' } });
  assert.equal(revised.statusCode, 200);
  current = new Date(dateAt('2031-01-01', 480));
  const rolled = await rows('2031-01-30', await session(app));
  assert.deepEqual(rolled.map(row => row.coachIds), [['wang']]);
});

test('周期排课支持多个时段，跨天补齐时保留单独停开的实例', async context => {
  let clock = now();
  const { app } = fixture(context, () => clock);
  const admin = await session(app);
  const response = await app.inject({
    method: 'POST', url: '/api/admin/classes', headers: admin,
    payload: { ...draft, weekdays: [0, 1, 2, 3, 4, 5, 6], startMinutes: [780, 900], requestKey: 'series' }
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().count, 60);
  const classes = (await app.inject({ url: scheduleUrl, headers: admin })).json<ManagedClass[]>().filter(row => row.title === draft.title);
  assert.equal(classes.length, 2);
  assert.equal((await app.inject({
    method: 'PUT', url: '/api/admin/class-sessions/' + classes[1].id,
    headers: admin, payload: { ...classes[1], status: 'CLOSED' }
  })).statusCode, 204);
  clock = new Date(dateAt('2031-01-01', 60));
  const resumed = await session(app);
  const sameDay = (await app.inject({ url: scheduleUrl, headers: resumed })).json<ManagedClass[]>().find(row => row.id === classes[1].id);
  assert.equal(sameDay?.status, 'CLOSED');
  const rolled = (await app.inject({ url: '/api/admin/classes?date=2031-01-30', headers: resumed })).json<ManagedClass[]>();
  assert.equal(rolled.filter(row => row.title === draft.title).length, 2);
});





test('教练仅能读取本人今日和本周日程，学员数据只包含姓名', async context => {
  const { app, db } = fixture(context);
  const admin = await session(app);
  const parent = await session(app, false);
  async function coach(profile: string) {
    const login = await app.inject({ method: 'POST', url: '/api/dev/coach-session', payload: { profile } });
    assert.equal(login.statusCode, 200);
    return { authorization: 'Bearer ' + login.json<{ token: string }>().token };
  }
  const li = await coach('coach-li');
  const wang = await coach('coach-wang');
  const url = '/api/coach/me/schedule';
  assert.equal((await app.inject({ url, headers: parent })).statusCode, 401);
  assert.equal((await app.inject({ url, headers: admin })).statusCode, 401);
  assert.equal((await app.inject({ url: '/api/me/account', headers: li })).statusCode, 401);
  assert.equal((await app.inject({ url: '/api/admin/users', headers: li })).statusCode, 401);
  assert.equal((await app.inject({
    method: 'POST', url: '/api/admin/accounts/parent/ledger', headers: li,
    payload: { points: 100, reason: '测试权限', reference: 'DENIED', requestKey: 'denied' }
  })).statusCode, 401);

  const group = { type: 'GROUP', classSessionId: today + '-strength' };
  const request = await app.inject({ method: 'POST', url: '/api/bookings', headers: parent,
    payload: { ...group, requestKey: 'coach-group' } });
  assert.equal(request.statusCode, 200);
  const pending = (await app.inject({ url, headers: li })).json<CoachSchedule>();
  assert.equal(pending.lessons.length, 1);
  assert.deepEqual(pending.lessons[0].childNames, []);
  assert.equal((await app.inject({
    method: 'POST', url: '/api/admin/bookings/' + request.json().id + '/approve', headers: admin
  })).statusCode, 204);
  db.prepare('UPDATE class_sessions SET training_plan = ? WHERE id = ?').run('守备脚步练习', group.classSessionId);
  const day = (await app.inject({ url: url + '?coachId=wang', headers: li })).json<CoachSchedule>();
  assert.equal(day.coachName,'李晨');assert.equal(day.lessons.length,1);
  assert.deepEqual(day.lessons[0].attendees,[{name:'陈同学',annual:false}]);
  assert.equal(day.lessons[0].trainingPlan,'守备脚步练习');
  const second = (await app.inject({ url, headers: wang })).json<CoachSchedule>();
  assert.equal(second.coachName, '王悦');
  assert.equal(second.lessons.length, 1);
  assert.deepEqual(second.lessons[0].childNames, []);
  assert.equal(second.lessons[0].bookedCount, 0);
  const week = (await app.inject({ url: url + '?period=week', headers: li })).json<CoachSchedule>();
  assert.equal(week.from, '2030-12-30');
  assert.equal(week.to, '2031-01-05');
  assert.ok(week.lessons.some(row => row.id === '2031-01-05-strength'));
  assert.equal(week.lessons.some(row => row.id === '2031-01-06-strength'), false);

  db.prepare('UPDATE class_sessions SET venue = ? WHERE id = ?').run('训练室 C', group.classSessionId);
  const refreshed = (await app.inject({ url, headers: li })).json<CoachSchedule>();
  assert.deepEqual(refreshed.lessons.map(row => [row.title, row.venue]), [['力量基础', '训练室 C']]);
});





test('两个独立 SQLite 连接并发写入，余额不足时调减与预约只能成功一笔', { timeout: 10_000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'wbc-points-race-'));
  const path = join(directory, 'race.sqlite');
  const db = openDatabase(path);
  const app = createApp(db, now);
  const workers: Worker[] = [];
  try {
    for (const isStaff of [true, false]) {
      workers.push(new Worker(new URL('./points-race-worker.ts', import.meta.url), { workerData: { path, today, isStaff } }));
    }
    const ready = await Promise.all(workers.map(worker => once(worker, 'message')));
    assert.deepEqual(ready, [['ready'], ['ready']]);
    const responses = Promise.all(workers.map(worker => once(worker, 'message')));
    for (const worker of workers) worker.postMessage('start');
    const results = (await responses).map(([result]) => result as { isStaff: boolean; status: number; body: { code?: string } });
    const winner = results.filter(result => result.status === 200);
    assert.equal(winner.length, 1);
    assert.deepEqual(results.filter(result => result.status !== 200).map(result => [result.status, result.body.code]),
      [[409, 'INSUFFICIENT_HOURS']]);
    const parent = await session(app, false);
    const account = (await app.inject({ url: '/api/me/account', headers: parent })).json();
    assert.equal(account.small.available,winner[0].isStaff ? 20 : 1140);
    assert.equal(account.entries.length,3);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM bookings').get()?.n, winner[0].isStaff ? 0 : 1);
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()));
    await app.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('登录返回服务端角色，退出只撤销当前会话，过期后不能继续读数据', async context => {
  let current = now();
  const { app } = fixture(context, () => current);
  const paths = [
    { role: 'PARENT', path: '/api/dev/session', payload: { profile: 'parent' }, own: '/api/me/account' },
    { role: 'COACH', path: '/api/dev/coach-session', payload: { profile: 'coach-li' }, own: '/api/coach/me/schedule' },
    { role: 'ADMIN', path: '/api/admin/session', payload: credentials, own: '/api/admin/users' }
  ];
  for (const { role, path, payload, own } of paths) {
    const authenticate = async () => {
      const result = await app.inject({ method: 'POST', url: path, payload });
      assert.equal(result.statusCode, 200);
      assert.equal(result.json().role, role);
      return { authorization: 'Bearer ' + result.json().token };
    };
    const first = await authenticate();
    const second = await authenticate();
    assert.notEqual(first.authorization, second.authorization);
    for (const endpoint of paths) {
      const response = await app.inject({ url: endpoint.own, headers: first });
      assert.equal(response.statusCode, own === endpoint.own ? 200 : 401);
    }
    assert.equal((await app.inject({ method: 'DELETE', url: path, headers: first, payload: {} })).statusCode, 204);
    assert.equal((await app.inject({ url: own, headers: first })).statusCode, 401);
    assert.equal((await app.inject({ url: own, headers: second })).statusCode, 200);
    current = new Date(current.getTime() + 8 * 60 * 60 * 1000);
    assert.equal((await app.inject({ url: own, headers: second })).statusCode, 401);
  }
});

test('管理员新增课程类型，班次及周期排课沿用类型和人数上限', async context => {
  let clock = now();
  const { app } = fixture(context, () => clock);
  const admin = await session(app);
  const parent = await session(app, false);
  const url = '/api/admin/course-types';
  const draftType = { name: '双人专项', maxStudents: 2, refundPercent: 75.5, requestKey: 'new-type' };
  const createType = (payload: object) => app.inject({ method: 'POST', url, headers: admin, payload });

  assert.equal((await app.inject({ url, headers: parent })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url, headers: parent, payload: draftType })).statusCode, 401);
  assert.equal((await createType({ ...draftType, refundPercent: 101 })).statusCode, 400);
  assert.equal((await createType({ ...draftType, refundPercent: 5.555 })).statusCode, 400);
  const created = await createType(draftType);
  assert.equal(created.statusCode, 200);
  const courseType = created.json();
  assert.equal(courseType.refundPercent, 75.5);
  assert.deepEqual((await createType(draftType)).json(), courseType);
  assert.equal((await createType({ ...draftType, requestKey: 'duplicate' })).json().code, 'COURSE_TYPE_EXISTS');
  for (const [name, refundPercent] of [['单人全退', 100], ['三人不退', 0]] as const) {
    assert.equal((await createType({ ...draftType, name, refundPercent, requestKey: name })).json().refundPercent, refundPercent);
  }
  const listed = await app.inject({ url, headers: admin });
  assert.equal(listed.json().length, 3);

  const payload = { ...draft, courseTypeId: courseType.id, weekdays: [0, 1, 2, 3, 4, 5, 6], requestKey: 'typed-plan' };
  const add = (body: object) => app.inject({ method: 'POST', url: '/api/admin/classes', headers: admin, payload: body });
  assert.equal((await add({ ...payload, courseTypeId: 'missing' })).statusCode, 404);
  assert.equal((await add({ ...payload, capacity: 3 })).json().code, 'COURSE_TYPE_CAPACITY');
  assert.equal((await add(payload)).json().count, 30);
  const list = (await app.inject({ url: scheduleUrl, headers: admin })).json<ManagedClass[]>();
  const row = list.find(item => item.title === draft.title);
  assert.ok(row);
  assert.equal(row.courseTypeId, courseType.id);
  assert.equal(row.courseTypeName, draftType.name);
  assert.equal(list.find(item => item.id === today + '-strength')?.courseTypeId, null);
  const schedule = (await app.inject({ url: '/api/schedule', headers: parent })).json<Schedule>();
  assert.equal(schedule.courses.find(item => item.id === row.id)?.courseTypeName, draftType.name);

  const configure = (fields: object) => app.inject({
    method: 'PUT', url: '/api/admin/class-sessions/' + row.id, headers: admin,
    payload: { ...draft, status: 'PUBLISHED', ...fields }
  });
  assert.equal((await configure({ capacity: 3 })).json().code, 'COURSE_TYPE_CAPACITY');
  assert.equal((await configure({ capacity: 1 })).statusCode, 204);
  const booking = await app.inject({
    method: 'POST', url: '/api/bookings', headers: parent,
    payload: { type: 'GROUP', classSessionId: row.id, requestKey: 'book-typed' }
  });
  assert.equal(booking.statusCode, 200);
  assert.equal((await configure({ courseTypeId: null })).statusCode, 204);
  assert.equal((await app.inject({
    method: 'POST', url: '/api/admin/bookings/' + booking.json().id + '/approve', headers: admin
  })).statusCode, 204);
  assert.equal((await app.inject({
    method: 'DELETE', url: '/api/admin/bookings/' + booking.json().id, headers: admin, payload: {}
  })).statusCode, 204);
  const account = (await app.inject({ url: '/api/me/account', headers: parent })).json();
  assert.equal(account.small.remaining,1200);
  assert.equal(account.entries[0].kind,'RELEASE');
  clock = new Date(dateAt('2031-01-01', 480));
  const renewed = await session(app);
  const rolled = (await app.inject({ url: '/api/admin/classes?date=2031-01-30', headers: renewed })).json<ManagedClass[]>();
  assert.equal(rolled.find(item => item.title === draft.title)?.courseTypeId, courseType.id);
});

test('旧客户端的类型和容量仍可读取，取消统一全额释放', async context => {
  const { app } = fixture(context);
  const headers = await session(app);
  const parent = await session(app, false);
  const catalog = '/api/admin/course-types';
  const original = { name: '打击', maxStudents: 2, refundPercent: 75 };
  const revised = { name: '新版打击', maxStudents: 1, refundPercent: 25 };
  const post = (url: string, payload: object) => app.inject({ method: 'POST', url, headers, payload });
  const old = (await post(catalog, { ...original, requestKey: 'create' })).json();
  const plan = { ...draft, courseTypeId: old.id, weekdays: [2], requestKey: 'plan' };
  assert.equal((await post('/api/admin/classes', plan)).statusCode, 200);
  const list = async () => (await app.inject({ url: scheduleUrl, headers })).json<ManagedClass[]>();
  const row = (await list()).find(item => item.courseTypeId === old.id)!;
  const book = (await app.inject({ method: 'POST', url: '/api/bookings', headers: parent,
    payload: { type: 'GROUP', classSessionId: row.id, requestKey: 'book' } })).json();
  assert.equal(book.refundPoints, 60);
  const edit = { method: 'PUT', url: catalog + '/' + old.id, headers, payload: { ...revised, requestKey: 'edit' } } as const;
  assert.equal((await app.inject({ ...edit, headers: parent })).statusCode, 401);
  const next = (await app.inject(edit)).json();
  assert.ok(next.id && next.id !== old.id);
  assert.deepEqual((await app.inject(edit)).json(), next);
  assert.equal((await app.inject({ ...edit, payload: { ...original, requestKey: 'stale' } })).statusCode, 409);
  const lesson = { ...draft, date: addDays(today, 1), capacity: 1, requestKey: 'new-class' };
  assert.equal((await post('/api/admin/classes', { ...lesson, courseTypeId: old.id })).statusCode, 404);
  assert.equal((await post('/api/admin/classes', { ...lesson, capacity: 2, courseTypeId: next.id })).statusCode, 400);
  assert.equal((await post('/api/admin/classes', { ...lesson, courseTypeId: next.id })).statusCode, 200);
  const newDay = (await app.inject({ url: '/api/admin/classes?date=' + lesson.date, headers })).json<ManagedClass[]>();
  const newRow = newDay.find(item => item.courseTypeId === next.id)!;
  const quote = async (id: string) => (await app.inject({ method: 'POST', url: '/api/admin/bookings/quote', headers,
    payload: { userId: 'other-parent', type: 'GROUP', classSessionId: id } })).json();
  const del = { method: 'DELETE', url: catalog + '/' + next.id, headers } as const;
  assert.equal((await app.inject({ ...del, headers: parent })).statusCode, 401);
  assert.equal((await app.inject(del)).statusCode, 204);
  assert.equal((await app.inject(del)).statusCode, 204);
  assert.deepEqual((await app.inject({ url: catalog, headers })).json(), []);
  assert.equal((await quote(newRow.id)).refundPoints, 60);
  assert.equal((await quote(row.id)).refundPoints, 60);
  assert.equal((await list()).find(item => item.id === row.id)?.courseTypeName, original.name);
  const [template] = (await app.inject({ url: '/api/admin/class-templates', headers })).json<ManagedTemplate[]>();
  assert.equal(template.courseTypeName, original.name);
  assert.equal(template.courseTypeMaxStudents, 2);
  assert.equal((await app.inject({ method: 'PUT', url: '/api/admin/class-templates/' + template.id, headers,
    payload: { ...template, requestKey: 'revise' } })).statusCode, 200);
  assert.equal((await app.inject({ method: 'PUT', url: '/api/admin/class-sessions/' + row.id, headers,
    payload: { ...draft, courseTypeId: old.id, status: 'PUBLISHED' } })).statusCode, 204);
  assert.equal((await post(catalog, { ...revised, requestKey: 'reuse-name' })).statusCode, 200);
  assert.equal((await app.inject({ url: '/api/me/bookings', headers: parent })).json()[0].refundPoints, 60);
});

test('管理员可在开课前取消，不同旧退还比例均全额释放且不重复记账', async context => {
  const { app, db } = fixture(context);
  const admin = await session(app);
  const parent = await session(app, false);
  const initial = [100, 50, 0] as const;
  const ids: string[] = [];
  for (const [i, refundPercent] of initial.entries()) {
    const type = await app.inject({ method: 'POST', url: '/api/admin/course-types', headers: admin,
      payload: { name: '退款测试 ' + i, maxStudents: 2, refundPercent, requestKey: 'refund-type-' + i } });
    assert.equal(type.statusCode, 200);
    const title = '退款班次 ' + i;
    const created = await app.inject({ method: 'POST', url: '/api/admin/classes', headers: admin,
      payload: { ...draft, title, startMinute: 840 + i * 60, courseTypeId: type.json().id, requestKey: 'refund-class-' + i } });
    assert.equal(created.statusCode, 200);
    const classes = (await app.inject({ url: scheduleUrl, headers: admin })).json<ManagedClass[]>();
    const row = classes.find(item => item.title === title);
    assert.ok(row);
    const booked = await app.inject({ method: 'POST', url: '/api/admin/bookings', headers: admin,
      payload: { classSessionId: row.id, userId: 'parent', type: 'GROUP', requestKey: 'refund-booking-' + i } });
    assert.equal(booked.statusCode, 200);
    ids.push(booked.json().id);
  }
  for (const id of ids) {
    const url = '/api/admin/bookings/' + id;
    const attempts = await Promise.all(Array.from({ length: 2 }, () => app.inject({ method: 'DELETE', url, headers: admin })));
    assert.ok(attempts.every(result => result.statusCode === 204));
    const entry=db.prepare("SELECT kind,delta,operator FROM hour_entries WHERE booking_id=? AND kind IN ('RELEASE','CANCEL')").all(id);
    assert.deepEqual(entry.map(e=>[e.kind,e.delta,e.operator]),[['RELEASE',0,'local-admin']]);
  }
  const account=(await app.inject({url:'/api/me/account',headers:parent})).json();
  assert.equal(account.small.used,0);assert.equal(account.small.remaining,1200);
});

test('周期训练计划生成到班次，旧版编辑保留计划，管理员可单节覆盖或清空', async context => {
  const { app } = fixture(context);
  const headers = await session(app);
  const templatePlan = '热身\n两人一组接传球';
  const plan = { ...draft, weekdays: [weekday(today)] };
  const create = (trainingPlan: unknown) => app.inject({ method: 'POST', url: '/api/admin/classes', headers,
    payload: { ...plan, trainingPlan, requestKey: 'plan' } });
  assert.equal((await create('训'.repeat(501))).statusCode, 400);
  assert.equal((await create(42)).statusCode, 400);
  assert.equal((await create(templatePlan)).statusCode, 200);
  const getTemplates = async () => (await app.inject({ url: '/api/admin/class-templates', headers })).json<ManagedTemplate[]>();
  const [template] = await getTemplates();
  assert.equal(template.trainingPlan, templatePlan);
  const getClass = async (day: string) => (await app.inject({ url: '/api/admin/classes?date=' + day, headers }))
    .json<ManagedClass[]>().find(row => row.title === draft.title)!;
  const editTemplate = (key: string, extra: object) => app.inject({ method: 'PUT', url: '/api/admin/class-templates/' + template.id, headers,
    payload: { ...plan, enabled: true, requestKey: key, ...extra } });
  assert.equal((await editTemplate('legacy', {})).statusCode, 200);
  const row = await getClass(today);
  assert.equal(row.trainingPlan, templatePlan);
  const editClass = (extra: object) => app.inject({ method: 'PUT', url: '/api/admin/class-sessions/' + row.id, headers,
    payload: { ...draft, status: 'PUBLISHED', ...extra } });
  assert.equal((await editClass({ trainingPlan: '体能训练' })).statusCode, 204);
  assert.equal((await editClass({})).statusCode, 204);
  assert.equal((await editTemplate('updated', { trainingPlan: '挥棒练习' })).statusCode, 200);
  assert.equal((await getClass(addDays(today, 7))).trainingPlan, '挥棒练习');
  assert.equal((await getClass(today)).trainingPlan, '体能训练');
  assert.equal((await editClass({ trainingPlan: '' })).statusCode, 204);
  assert.equal((await getClass(today)).trainingPlan, '');
});

test('周期模板变更保留已有预约和单独停开的班次，停用后停止补排', async context => {
  let current = now();
  const { app } = fixture(context, () => current);
  const admin = await session(app);
  const parent = await session(app, false);
  const planned = { ...draft, weekdays: [0, 1, 2, 3, 4, 5, 6], startMinutes: [870, 960] };
  assert.equal((await app.inject({ method: 'POST', url: '/api/admin/classes', headers: admin,
    payload: { ...planned, requestKey: 'template' } })).statusCode, 200);
  const [template] = (await app.inject({ url: '/api/admin/class-templates', headers: admin })).json();
  const classes = async () => (await app.inject({ url: scheduleUrl, headers: admin })).json<ManagedClass[]>();
  const [booked, closed] = (await classes()).filter(row => row.title === draft.title);
  assert.equal((await app.inject({ method: 'PUT', url: '/api/admin/class-sessions/' + closed.id, headers: admin,
    payload: { ...closed, status: 'CLOSED' } })).statusCode, 204);
  assert.equal((await app.inject({ method: 'POST', url: '/api/bookings', headers: parent,
    payload: { type: 'GROUP', classSessionId: booked.id, requestKey: 'template-booked' } })).statusCode, 200);

  const revise = (enabled: boolean, key: string) => app.inject({ method: 'PUT', url: '/api/admin/class-templates/' + template.id,
    headers: admin, payload: { ...planned, title: '更新后的课程', points: 60, enabled, requestKey: key } });
  const changed = await revise(true, 'update-template');
  assert.equal(changed.statusCode, 200);
  assert.equal((await classes()).find(row => row.id === booked.id)?.points,draft.duration);
  assert.equal((await classes()).find(row => row.id === closed.id)?.status, 'CLOSED');
  const nextDate = '/api/admin/classes?date=2031-01-01';
  let future = (await app.inject({ url: nextDate, headers: admin })).json<ManagedClass[]>();
  assert.equal(future.filter(row => row.title === '更新后的课程' && row.points === 60).length, 2);

  assert.equal((await revise(false, 'pause-template')).statusCode, 200);
  assert.equal((await classes()).find(row => row.id === booked.id)?.status, 'PUBLISHED');
  const schedule = (await app.inject({ url: '/api/schedule', headers: parent })).json<Schedule>();
  assert.ok(!schedule.courses.some(row => row.id === booked.id || row.title === '更新后的课程'));
  future = (await app.inject({ url: nextDate, headers: admin })).json<ManagedClass[]>();
  assert.ok(!future.some(row => row.title === '更新后的课程' && row.status === 'PUBLISHED'));
  current = new Date(dateAt('2031-01-01', 480));
  const nextAdmin = await session(app);
  const rolled = (await app.inject({ url: '/api/admin/classes?date=2031-01-30', headers: nextAdmin })).json<ManagedClass[]>();
  assert.ok(!rolled.some(row => row.title === '更新后的课程'));
});

test('教练介绍双端共享，停用后从公开名录移除并限制登录',async context=>{
  const {app}=fixture(context),headers=await session(app);
  const draft={name:'测试教练',introduction:'专注守备训练'};
  const added=await app.inject({method:'POST',url:'/api/admin/coaches',headers,payload:{...draft,requestKey:'new-coach'}});
  assert.equal(added.statusCode,200);const {id}=added.json();
  const list=async()=>(await app.inject({url:'/api/public/coaches'})).json<{id:string;name:string;introduction:string}[]>();
  assert.deepEqual((await list()).find(c=>c.id===id),{id,...draft,surname:'测',avatarKey:null});
  assert.equal((await app.inject({method:'PUT',url:'/api/admin/coaches/'+id,headers,payload:{...draft,enabled:false}})).statusCode,204);
  assert.ok(!(await list()).some(c=>c.id===id));
  assert.equal((await app.inject({method:'POST',url:'/api/dev/coach-session',payload:{profile:'coach-'+id}})).statusCode,400);
});

test('队员档案不按电话、联系人或账号搜索，代约仍可按联系人检索，教练不可读取', async context => {
  const { app } = fixture(context);
  const admin = await session(app);
  const parent = await session(app, false);
  const otherLogin = await app.inject({ method: 'POST', url: '/api/dev/session', payload: { profile: 'other-parent' } });
  const other = { authorization: 'Bearer ' + otherLogin.json().token };
  const contact = { name: '演示家长', phone: '13800138000' };
  const url = '/api/me/contact';
  assert.equal((await app.inject({ method: 'PUT', url, headers: parent, payload: { ...contact, phone: 'abc' } })).statusCode, 400);
  assert.deepEqual((await app.inject({ method: 'PUT', url, headers: parent, payload: { ...contact, userId: 'other-parent' } })).json(), contact);
  assert.deepEqual((await app.inject({ url, headers: other })).json(), { contact: null });
  const searchUrl = '/api/admin/parents?q=13800';
  assert.equal((await app.inject({ url: searchUrl, headers: parent })).statusCode, 401);
  const login = await app.inject({ method: 'POST', url: '/api/dev/coach-session', payload: { profile: 'coach-li' } });
  assert.equal((await app.inject({ url: searchUrl, headers: { authorization: 'Bearer ' + login.json().token } })).statusCode, 401);
  for (const q of ['13800','演示家长','parent','other-parent']) {
    const url = '/api/admin/parents?q=' + encodeURIComponent(q);
    assert.deepEqual((await app.inject({ url, headers: admin })).json(), []);
    assert.deepEqual((await app.inject({ url:url+'&profile=submitted&page=1', headers: admin })).json().rows, []);
  }
  const bookingUrl = searchUrl + '&purpose=booking&status=APPROVED';
  const results = (await app.inject({ url: bookingUrl, headers: admin })).json();
  assert.equal(results.length, 1);
  assert.equal(results[0].id, 'parent');
  assert.deepEqual(results[0].contact, contact);
  assert.equal(results[0].child.birthMonth, '2016-08');
  assert.equal((await app.inject({ method: 'DELETE', url, headers: parent })).statusCode, 204);
  assert.deepEqual((await app.inject({ url: bookingUrl, headers: admin })).json(), []);
});

test('教练排序由双端共用，重试幂等，过期或不完整的名单不会覆盖新顺序', async context => {
  const { app } = fixture(context);
  const admin = await session(app);
  const web = await app.inject({ method: 'POST', url: '/wbctraining/admin/api/session', payload: credentials });
  const webHeaders = { authorization: 'Bearer ' + web.json().token };
  const list = async (url: string, headers?: { authorization: string }) =>
    (await app.inject({ url, headers })).json<{ id: string }[]>().map(coach => coach.id);
  const mini = '/api/admin/coaches', browser = '/wbctraining/admin/api/coaches', directory = '/api/public/coaches';
  const original = await list(mini, admin);
  const order = original.slice().reverse();
  const save = (url: string, headers: { authorization: string }, expected: string[], order: string[]) =>
    app.inject({ method: 'PUT', url: url + '/order', headers, payload: { expected, order } });
  assert.equal((await save(mini, await session(app, false), original, order)).statusCode, 401);
  assert.equal((await save(browser, webHeaders, original, order)).statusCode, 204);
  assert.deepEqual(await list(directory), order);
  assert.deepEqual(await list(mini, admin), order);
  assert.equal((await save(mini, admin, original, order)).statusCode, 204);
  assert.equal((await save(mini, admin, order, order.map(() => order[0]!))).statusCode, 400);
  const added = await app.inject({ method: 'POST', url: mini, headers: admin,
    payload: { name: 'A 教练', requestKey: 'append-coach' } });
  assert.equal(added.statusCode, 200);
  const appended = [...order, added.json().id];
  assert.deepEqual(await list(directory), appended);
  assert.equal((await save(browser, webHeaders, order, original)).statusCode, 409);
  const update = (enabled: boolean) => app.inject({ method: 'PUT', url: mini + '/' + order[0], headers: admin,
    payload: { name: '改名的教练', enabled } });
  assert.equal((await update(false)).statusCode, 204);
  assert.deepEqual(await list(directory), appended.slice(1));
  assert.deepEqual(await list(browser, webHeaders), appended);
  assert.equal((await update(true)).statusCode, 204);
  assert.deepEqual(await list(directory), appended);
});

test('双端排课独立设置训练时段和课时费用，按费用占用和结算', async context => {
  let current = now();
  const {app, db} = fixture(context, () => current);
  const admin = await session(app), parent = await session(app, false);
  const post = (chargeMinutes?: number) => app.inject({method:'POST', url:'/api/admin/classes', headers:admin,
    payload:{...draft, title:'费用测试', duration:120, chargeMinutes, requestKey:'fee-'+chargeMinutes}});
  assert.equal((await post(29)).statusCode,400);
  assert.equal((await post()).statusCode,200);
  const classes = async () => (await app.inject({url:scheduleUrl,headers:admin})).json<ManagedClass[]>();
  const lesson = (await classes()).find(c => c.title==='费用测试')!;
  assert.equal(lesson.points,120);
  const edit = (chargeMinutes:number) => app.inject({method:'PUT', url:'/wbctraining/admin/api/class-sessions/'+lesson.id,
    headers:admin, payload:{...lesson,chargeMinutes,status:'PUBLISHED'}});
  assert.equal((await edit(30)).statusCode,204);
  assert.equal((await edit(90)).statusCode,204);
  assert.equal((await classes()).find(c=>c.id===lesson.id)?.duration,120);
  const booked = await app.inject({method:'POST',url:'/api/bookings',headers:parent,
    payload:{type:'GROUP',classSessionId:lesson.id,requestKey:'fee-test'}});
  assert.equal(booked.json().status,'PENDING');
  assert.equal(booked.json().points,90);
  assert.equal((await edit(60)).json().code,'BOOKED_TERMS');
  assert.equal((await app.inject({method:'POST',url:'/api/admin/bookings/'+booked.json().id+'/approve',headers:admin})).statusCode,204);
  current=new Date(lesson.endsAt);
  const {settleDue}=await import('../src/training-hours.ts');
  settleDue(db,current.toISOString());
  settleDue(db,current.toISOString());
  assert.deepEqual(db.prepare("SELECT delta FROM hour_entries WHERE booking_id=? AND kind='USE'").all(booked.json().id).map(e=>e.delta),[-90]);
});

test('取消申请以提交时间判断 24 小时边界，审核前保留名额与占用，重复审核只释放一次', async context => {
  let current=now();
  const {app,db}=fixture(context,()=>current);
  const admin=await session(app), parent=await session(app,false);
  const day=addDays(today,1);
  const classId=day+'-strength';
  const [lesson]=(await app.inject({url:'/api/admin/classes?date='+day,headers:admin})).json<ManagedClass[]>().filter(c=>c.id===classId);
  const booked=await app.inject({method:'POST',url:'/api/bookings',headers:parent,payload:{type:'GROUP',classSessionId:classId,requestKey:'request'}});
  const id=booked.json().id;
  const post=(url:string,headers:typeof admin,payload:object={})=>app.inject({method:'POST',url,headers,payload});
  const url='/api/me/bookings/'+id+'/cancellation', staffPath='/api/admin/bookings/'+id;
  current=new Date(Date.parse(lesson.startsAt)-86400000);
  const owner=await session(app,false), reviewer=await session(app);
  const other=(await app.inject({method:'POST',url:'/api/dev/session',payload:{profile:'other-parent'}})).json();
  assert.equal((await post(url,{authorization:'Bearer '+other.token})).statusCode,404);
  assert.equal((await post(url,owner)).statusCode,204);
  assert.equal((await post(url,owner)).statusCode,204);
  const queue=async(headers:typeof admin)=>(await app.inject({url:'/api/admin/bookings?pending=1',headers})).json<ManagedBooking[]>();
  const week=async (token:typeof owner)=>(await app.inject({url:'/api/schedule?week='+day,headers:token})).json<Schedule>().courses;
  const ours=(await week(owner)).find(c=>c.id===classId)!.familyBookings!;
  assert.equal(ours.length,1);
  assert.equal(ours[0].id,id);
  assert.ok(ours[0].cancelRequestId);
  assert.deepEqual((await week({authorization:'Bearer '+other.token})).find(c=>c.id===classId)?.familyBookings,[]);
  const first=(await queue(reviewer)).find(b=>b.id===id)!;
  assert.ok(first.cancelRequestId && !first.canApprove);
  assert.equal((await post(staffPath+'/approve',reviewer)).statusCode,409);
  const review=(requestId:string,decision:string,headers=reviewer)=>post(staffPath+'/cancellation',headers,{requestId,decision});
  assert.equal((await review(first.cancelRequestId,'DENY')).statusCode,204);
  assert.equal((await post(staffPath+'/approve',reviewer)).statusCode,204);
  current=new Date(current.getTime()+1);
  assert.equal((await post(url,owner,{deniedCancelId:first.cancelRequestId})).json().code,'CANCEL_NOT_ALLOWED');
  current=new Date(current.getTime()-1);
  assert.equal((await post(url,owner,{deniedCancelId:first.cancelRequestId})).statusCode,204);
  const second=(await queue(reviewer)).find(b=>b.id===id)!;
  assert.notEqual(first.cancelRequestId,second.cancelRequestId);
  assert.equal((await review(first.cancelRequestId,'APPROVE')).statusCode,409);
  current=new Date(lesson.endsAt);
  const late=await session(app);
  assert.equal((await queue(late)).some(b=>b.id===id),true);
  assert.equal(db.prepare("SELECT count(*) AS n FROM hour_entries WHERE booking_id=? AND kind='USE'").get(id)?.n,0);
  for(let i=0;i<2;i++) assert.equal((await review(second.cancelRequestId!,'APPROVE',late)).statusCode,204);
  const events=db.prepare('SELECT kind FROM hour_entries WHERE booking_id=? ORDER BY id').all(id).map(e=>e.kind);
  assert.deepEqual(events,['HOLD','RELEASE']);
});

test('教练照片和复姓在双端同步，停用照片仅管理员可读', async context => {
  const {app}=fixture(context), headers=await session(app);
  const {default:sharp}=await import('sharp');
  const image=(await sharp({create:{width:40,height:70,channels:3,background:'#651c32'}}).png().toBuffer()).toString('base64');
  const draft={name:'欧阳晨',introduction:'守备',image,requestKey:'photo'};
  const post=()=>app.inject({method:'POST',url:'/wbctraining/admin/api/coaches',headers,payload:draft});
  const response=await post();
  assert.equal(response.statusCode,200);
  const row=response.json();
  assert.equal((await post()).json().id,row.id);
  assert.equal(row.surname,'欧阳');
  const url='/api/admin/coaches/'+row.id;
  const photo='/api/coach-avatars/'+row.avatarKey;
  assert.equal((await app.inject({url,headers})).json().avatarKey,row.avatarKey);
  assert.equal((await app.inject({url:photo})).headers['content-type'],'image/jpeg');
  const invalid=await app.inject({method:'PUT',url,headers,payload:{...draft,enabled:true,image:'invalid'}});
  assert.equal(invalid.statusCode,400);
  const stop=await app.inject({method:'PUT',url,headers,payload:{name:row.name,enabled:false}});
  assert.equal(stop.statusCode,204);
  assert.equal((await app.inject({url:photo})).statusCode,404);
  const preview=url+'/photo/'+row.avatarKey;
  assert.equal((await app.inject({url:preview})).statusCode,401);
  assert.match((await app.inject({url:preview,headers})).json().image,/^data:image\/jpeg;base64,/);
});

test('纯教练账号不列入未建档队员，兼任家长的教练仍可管理真实队员', async context => {
  const {app,db}=fixture(context);
  const headers=await session(app);
  db.exec(`INSERT INTO users(id) VALUES ('coach-only');
    INSERT INTO wechat_accounts(user_id,app_id,open_id,coach_id,is_parent) VALUES
      ('coach-only','','a','li',0),('parent','','b','wang',1)`);
  const ids=async (profile:string)=>{
    const rows=(await app.inject({url:'/api/admin/parents?profile='+profile,headers})).json();
    return rows.map((r:{id:string})=>r.id);
  };
  assert.deepEqual(await ids('missing'),['new-parent']);
  assert.deepEqual(await ids('submitted'),['parent','other-parent']);
});

test('误建档案归档后保留原记录，旧链接、关联、代约和导出不能再选到它，同名队员不受影响', async context => {
  const {app,db}=fixture(context);
  const headers=await session(app);
  const parent=await session(app,false);
  const read=(path:string)=>app.inject({url:'/api/admin/'+path,headers});
  db.exec("UPDATE children SET name='同名',jersey_number='09' WHERE player_id='parent'; UPDATE children SET name='同名' WHERE player_id='other-parent'");
  const original=()=>['children','parent_players','registrations','hour_entries','ledger','coaches','class_sessions'].map(table=>
    db.prepare('SELECT * FROM '+table).all());
  const before=original();
  db.prepare("UPDATE players SET archived_at=? WHERE id='parent'").run(now().toISOString());
  for (const path of ['parents?profile=submitted&q=','parents?purpose=booking&status=APPROVED&q=','player-search?q=']) {
    const response=await read(path+encodeURIComponent('同名'));
    assert.deepEqual(response.json().map((row:{id:string})=>row.id),['other-parent']);
  }
  assert.deepEqual((await read('player-links?status=APPROVED&playerId=parent')).json(),[]);
  assert.equal((await read('parents/parent')).statusCode,404);
  assert.equal((await read('accounts/parent')).statusCode,404);
  const csv=await read('exports/players?format=csv');
  assert.equal(csv.statusCode,200);
  assert.equal(csv.body.split('同名').length-1,1);
  const write=await app.inject({url:'/api/admin/accounts/parent/ledger',method:'POST',headers,
    payload:{kind:'CREDIT',source:'LARGE',minutes:60,requestKey:'archived',reason:'归档测试'}});
  assert.equal(write.statusCode,404);
  const list=await app.inject({url:'/api/me/players',headers:parent});
  assert.deepEqual(list.json().players,[]);
  assert.equal((await app.inject({url:'/api/schedule',headers:parent})).statusCode,403);
  assert.deepEqual(original(),before);
});
