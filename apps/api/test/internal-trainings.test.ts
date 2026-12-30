import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { AdminAgendaItem, CoachSchedule } from '../../../packages/shared/contracts.js';
import { createApp } from '../src/app.ts';
import { openDatabase } from '../src/database.ts';
import { addDays, dateAt, weekday } from '../src/time.ts';

const web = '/wbctraining/admin/api';
const mini = '/api/admin';
const coachPath = '/api/coach/me/schedule';
const notices = web + '/manual-notices';
const date = '2030-12-31';
const li = { id: 'li', name: '李晨' };
const wang = { id: 'wang', name: '王悦' };
const morning = { start: '11:00', end: '12:00', items: [
  { title: '传接球', details: [] }, { title: '互换练习', details: ['A组投手牵制', 'B组看投手离垒'] }
] };
const afternoon = { start: '14:00', end: '15:00', items: [{ title: '开放式打击', details: ['强分触击'] }] };
const draft = {
  title: '冬训内部合练', date, venue: '三号打击道', coaches: [li, wang], periods: [morning, afternoon],
  trainingPlan: '仅供整理的未确认原稿', warning: '管理员核对提醒', source: '', edited: true, single: false
};
const regular = {
  title: '常规训练', venue: '一号场地', date, coachId: li.id, startMinute: 840,
  duration: 60, capacity: 4, classKind: 'SMALL'
};

async function fixture(t: TestContext, file = ':memory:', clock = () => new Date(dateAt(date, 480))) {
  const db = openDatabase(file);
  const password = 'test-internal-training';
  const app = createApp(db, clock, { webAdminPassword: password });
  t.after(() => app.close());
  async function login(url: string, payload: object) {
    const response = await app.inject({ method: 'POST', url, payload });
    assert.equal(response.statusCode, 200);
    return { authorization: 'Bearer ' + response.json().token };
  }
  const admin = await login(web + '/session', { password });
  const staff = await login(mini + '/session', { password: process.env.WBC_ADMIN_PASSWORD ?? 'wbc-demo-2026' });
  const coach = (id: string) => login('/api/dev/coach-session', { profile: 'coach-' + id });
  const put = (id: string, revision: number, value = draft, scheduled?: unknown, headers = admin) =>
    app.inject({ method: 'PUT', url: notices + '/' + id, headers, payload: { revision, draft: value, scheduled } });
  const cancel = (id: string, revision: unknown, headers = staff) =>
    app.inject({ method: 'POST', url: (headers === admin ? web : mini) + '/internal-trainings/' + id + '/cancel',
      headers, payload: { revision } });
  const get = async (url: string, headers = admin) => {
    const response = await app.inject({ url, headers });
    assert.equal(response.statusCode, 200, url + ' ' + response.body.slice(0, 100));
    return response;
  };
  const agenda = async (day = date, headers = admin, view = 'day') => {
    const url = (headers === admin ? web : mini) + '/schedule?date=' + day + '&view=' + view + '&includeInternal=1';
    return (await get(url, headers)).json<AdminAgendaItem[]>().filter(row => row.type === 'INTERNAL');
  };
  const own = async (headers: typeof staff, query = 'period=today') =>
    (await get(coachPath + '?' + query + '&includeInternal=1', headers)).json<CoachSchedule>().internalTrainings;
  const addClass = (patch: object = {}) => app.inject({ method: 'POST', url: mini + '/classes', headers: staff,
    payload: { ...regular, ...patch, requestKey: randomUUID() } });
  return { app, db, admin, staff, coach, login, get, put, cancel, agenda, own, addClass };
}

function conflict(response: { statusCode: number; body: string }, code = 'SCHEDULE_CONFLICT') {
  assert.equal(response.statusCode, 409, response.body);
  assert.equal(JSON.parse(response.body).code, code);
}

test('版本 31 升级不自动排入旧通知，历史版本完整，主动加入日程后重启仍可读取', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wbc-internal-trainings-'));
  const file = join(dir, 'test.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const prior = openDatabase(file);
  const id = randomUUID();
  try {
    prior.exec(`DROP INDEX manual_agenda_date;
      DROP TRIGGER trace_manual_training_notices_INSERT;
      ALTER TABLE manual_training_notices DROP COLUMN scheduled;
      PRAGMA user_version=31;`);
    const insert = prior.prepare('INSERT INTO manual_training_notices(notice_id,revision,draft,updated_at) VALUES (?,?,?,?)');
    insert.run(id, 1, JSON.stringify({ ...draft, title: '旧版标题' }), dateAt(date, 400));
    insert.run(id, 2, JSON.stringify(draft), dateAt(date, 420));
  } finally {
    prior.close();
  }
  const first = await fixture(t, file);
  assert.equal(first.db.prepare('PRAGMA user_version').get()?.user_version, 32);
  assert.deepEqual((await first.get(notices + '/' + id)).json(), {
    id, revision: 2, draft, scheduled: false, updatedAt: dateAt(date, 420)
  });
  assert.deepEqual(await first.agenda(), []);
  assert.equal((await first.put(id, 2, draft, true)).json().revision, 3);
  await first.app.close();
  const { db, agenda, cancel } = await fixture(t, file);
  assert.deepEqual((await agenda()).map(row => row.revision), [3, 3]);
  assert.equal((await cancel(id, 3)).statusCode, 200);
  const history = db.prepare('SELECT scheduled, draft FROM manual_training_notices ORDER BY seq').all();
  assert.deepEqual(history.map(row => row.scheduled), [0, 0, 1, 0]);
  assert.deepEqual(history.map(row => JSON.parse(String(row.draft))), [{ ...draft, title: '旧版标题' }, draft, draft, draft]);
  const trace = db.prepare("SELECT current FROM business_changes WHERE table_name='manual_training_notices' ORDER BY id").all();
  assert.deepEqual(trace.map(row => JSON.parse(String(row.current)).scheduled), [1, 0]);
  assert.doesNotMatch(JSON.stringify(trace), /未确认原稿|王悦|传接球/);
});

test('旧版保存默认不排入日程，开关变化写入新版本，双端管理员和相关教练按时段查看已确认的内容', async t => {
  const { get, put, staff, coach, agenda, own } = await fixture(t);
  const id = randomUUID();
  const a = await coach(li.id), b = await coach(wang.id);
  const original = (await get(mini + '/schedule?date=' + date, staff)).json();
  const lessons = (await get(coachPath, a)).json();
  assert.equal((await put(id, 0)).json().scheduled, false);
  assert.deepEqual(await agenda(), []);
  const saved = (await put(id, 1, draft, true)).json();
  assert.equal(saved.revision, 2);
  assert.equal(saved.scheduled, true);
  assert.deepEqual((await get(notices + '/' + id)).json(), saved);
  assert.equal((await get(notices)).json().items[0].scheduled, true);
  assert.deepEqual((await get(mini + '/schedule?date=' + date, staff)).json(), original);
  assert.deepEqual((await get(coachPath, a)).json(), lessons);
  assert.deepEqual((await get(coachPath + '?includeInternal=1', a)).json().lessons, lessons.lessons);
  const rows = await agenda();
  assert.equal(rows.length, 2);
  assert.equal(new Set(rows.map(row => row.id)).size, 2);
  const times = [[660, 720], [840, 900]];
  rows.forEach((row, i) => {
    assert.ok(typeof row.id === 'string' && row.id);
    assert.deepEqual(row, { type: 'INTERNAL', id: row.id, noticeId: id, revision: 2, date,
      title: draft.title, venue: draft.venue, coachIds: ['li', 'wang'], coachName: '李晨、王悦',
      startsAt: dateAt(date, times[i][0]), endsAt: dateAt(date, times[i][1]), trainingPlan: row.trainingPlan, periodCount: 2 });
    for (const item of draft.periods[i].items) {
      for (const text of [item.title, ...item.details]) assert.ok(row.trainingPlan.includes(text));
    }
    assert.doesNotMatch(row.trainingPlan, /未确认原稿|管理员核对提醒/);
  });
  assert.doesNotMatch(rows[0].trainingPlan, /打击|触击/);
  assert.doesNotMatch(rows[1].trainingPlan, /传接球|互换|牵制|离垒/);
  assert.deepEqual(await agenda(date, staff), rows);
  assert.deepEqual(await agenda(addDays(date, -1), staff, 'week'), rows);
  assert.deepEqual(await agenda(addDays(date, 1)), []);
  assert.deepEqual(await own(a), rows);
  assert.deepEqual(await own(b, 'period=week&date=2031-01-01'), rows);
  assert.deepEqual(await own(b, 'period=week&date=2031-01-06'), []);
  const revised = { ...draft, date: '2031-01-01', coaches: [wang], periods: [afternoon], single: true };
  assert.equal((await put(id, 2, revised)).json().scheduled, true);
  assert.deepEqual(await agenda(), []);
  assert.deepEqual(await own(a, 'period=week&coachId=wang'), []);
  const next = await agenda(revised.date);
  assert.deepEqual(await own(b, 'period=week'), next);
  assert.deepEqual(next.map(row => [row.revision, row.periodCount, row.coachIds, row.startsAt]),
    [[3, 1, ['wang'], dateAt(revised.date, 840)]]);
  assert.equal((await put(id, 3, revised, false)).json().scheduled, false);
  assert.deepEqual(await agenda(revised.date), []);
  assert.equal((await get(notices)).json().items[0].scheduled, false);
});

test('家长和游客课表无内部训练，不能预约或越权操作，全程不创建课程、不改预约和课时', async t => {
  const { app, db, staff, coach, login, get, put, cancel, agenda } = await fixture(t);
  const id = randomUUID();
  const parent = await login('/api/dev/session', { profile: 'parent' });
  const trainer = await coach(li.id);
  const state = () => ['class_sessions', 'bookings', 'ledger', 'hour_entries']
    .map(table => db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all());
  const visible = async () => Promise.all([
    get('/api/schedule?week=' + date + '&includeInternal=1', parent),
    get('/api/public/schedule?includeInternal=1', { authorization: '' }),
    get('/api/me/bookings', parent), get('/api/me/account', parent), get(mini + '/classes?date=' + date, staff)
  ].map(async response => (await response).json()));
  const before = state(), publicBefore = await visible();
  assert.equal((await put(id, 0, draft, true)).statusCode, 200);
  assert.deepEqual(await visible(), publicBefore);
  assert.deepEqual(state(), before);
  const [first] = await agenda();
  for (const headers of [parent, trainer, { authorization: '' }]) {
    assert.equal((await app.inject({ url: mini + '/schedule?date=' + date + '&includeInternal=1', headers })).statusCode, 401);
    assert.equal((await cancel(id, 1, headers)).statusCode, 401);
  }
  for (const headers of [parent, trainer, staff]) {
    assert.equal((await put(id, 1, draft, false, headers)).statusCode, 401);
    assert.equal((await app.inject({ url: notices + '/' + id, headers })).statusCode, 401);
  }
  assert.equal((await app.inject({ url: coachPath + '?includeInternal=1', headers: parent })).statusCode, 401);
  for (const type of ['GROUP', 'INTERNAL']) {
    const result = await app.inject({ method: 'POST', url: '/api/bookings', headers: parent,
      payload: { type, classSessionId: first.id, requestKey: randomUUID() } });
    assert.ok([400, 404].includes(result.statusCode), result.body);
  }
  assert.equal((await cancel(id, 1)).statusCode, 200);
  assert.deepEqual(state(), before);
  assert.deepEqual(await visible(), publicBefore);
});

test('管理员跨端取消整份通知，重复请求幂等，过期取消和并发编辑不能覆盖新版本', async t => {
  const { db, admin, get, put, cancel, agenda, own, coach } = await fixture(t);
  const id = randomUUID();
  const saved = await put(id, 0, draft, true);
  assert.deepEqual((await put(id, 0, draft, true)).json(), saved.json());
  assert.deepEqual((await put(id, 1, draft, true)).json(), saved.json());
  const edit = { ...draft, title: '调整后的集训' };
  assert.equal((await put(id, 1, edit, true)).json().revision, 2);
  conflict(await cancel(id, 1), 'MANUAL_NOTICE_CHANGED');
  const cancelled = { noticeId: id, revision: 3, scheduled: false };
  assert.deepEqual((await cancel(id, 2)).json(), cancelled);
  assert.deepEqual((await cancel(id, 2, admin)).json(), cancelled);
  conflict(await put(id, 2, edit, true), 'MANUAL_NOTICE_CHANGED');
  assert.deepEqual(await agenda(), []);
  assert.deepEqual(await own(await coach(wang.id)), []);
  const detail = (await get(notices + '/' + id)).json();
  assert.equal(detail.scheduled, false);
  assert.deepEqual(detail.draft, edit);
  assert.equal((await put(id, 3, edit, true)).json().revision, 4);
  conflict(await cancel(id, 2, admin), 'MANUAL_NOTICE_CHANGED');
  const attempts = await Promise.all([cancel(id, 4, admin), put(id, 4, draft, true)]);
  assert.deepEqual(attempts.map(r => r.statusCode).sort(), [200, 409]);
  conflict(attempts.find(r => r.statusCode === 409)!, 'MANUAL_NOTICE_CHANGED');
  const last = (await get(notices + '/' + id)).json();
  assert.equal(last.revision, 5);
  const cancelledFirst = attempts[0].statusCode === 200;
  assert.equal(last.scheduled, !cancelledFirst);
  assert.deepEqual(last.draft, cancelledFirst ? edit : draft);
  assert.equal((await agenda()).length, cancelledFirst ? 0 : 2);
  assert.deepEqual(db.prepare('SELECT revision FROM manual_training_notices ORDER BY seq').all()
    .map(row => row.revision), [1, 2, 3, 4, 5]);
});

test('往期内部训练可以修订和取消，保留每一版通知，非法排入标记和取消版本不写入', async t => {
  const { db, admin, put, get, cancel, agenda, coach, own } = await fixture(t);
  const id = randomUUID();
  const past = { ...draft, date: addDays(date, -8) };
  for (const flag of [0, 1, 'true', 'false', null]) assert.equal((await put(id, 0, past, flag)).statusCode, 400);
  assert.equal((await put(id, 0, past, true)).statusCode, 200);
  for (const revision of [0, -1, 1.5, '1', null]) assert.equal((await cancel(id, revision)).statusCode, 400);
  const updated = { ...past, venue: '新训练场地' };
  assert.equal((await put(id, 1, updated, true)).json().revision, 2);
  const entries = await agenda(past.date);
  assert.deepEqual(entries.map(row => row.venue), [updated.venue, updated.venue]);
  assert.deepEqual(await own(await coach(li.id), 'period=week&date=' + past.date), entries);
  assert.deepEqual((await cancel(id, 2, admin)).json(), { noticeId: id, revision: 3, scheduled: false });
  assert.deepEqual(await agenda(past.date), []);
  assert.deepEqual((await get(notices + '/' + id)).json().draft, updated);
  assert.deepEqual(db.prepare('SELECT draft FROM manual_training_notices ORDER BY seq').all()
    .map(row => JSON.parse(String(row.draft))), [past, updated, updated]);
});

test('内部训练与常规课双向检查全部教练和时段，允许相邻、不同教练并行，冲突不留下半份日程', async t => {
  const { app, get, staff, put, cancel, agenda, addClass } = await fixture(t);
  const id = randomUUID();
  const onlyWang = { ...draft, coaches: [wang] };
  assert.equal((await put(id, 0, onlyWang, true)).statusCode, 200);
  const second = randomUUID();
  conflict(await put(second, 0, draft, true));
  const paired = { coachId: li.id, coachIds: [li.id, wang.id] };
  conflict(await addClass(paired));
  const parallel = await addClass();
  assert.equal(parallel.statusCode, 200);
  const lesson = parallel.json().created[0].id;
  conflict(await app.inject({ method: 'PUT', url: mini + '/class-sessions/' + lesson, headers: staff,
    payload: { ...regular, ...paired, status: 'PUBLISHED' } }));
  conflict(await put(id, 1, draft, true));
  assert.deepEqual((await get(notices + '/' + id)).json().draft, onlyWang);
  assert.deepEqual((await agenda()).map(row => row.coachIds), [['wang'], ['wang']]);
  assert.equal((await cancel(id, 1)).statusCode, 200);
  conflict(await put(second, 0, draft, true));
  assert.deepEqual(await agenda(), []);
  assert.equal((await put(second, 0, draft, false)).json().revision, 1);
  conflict(await put(second, 1, draft, true));
  const adjacent = { ...draft, periods: [morning, { ...afternoon, start: '13:00', end: '14:00' }] };
  assert.equal((await put(second, 1, adjacent, true)).statusCode, 200);
  assert.equal((await addClass({ ...paired, startMinute: 720 })).statusCode, 200);
  conflict(await addClass({ ...paired, startMinute: 721 }));
  assert.equal((await agenda()).length, 2);
});

test('周期课后续周与内部训练冲突时整批回滚，已有周期课阻止冲突训练，改模板失败保留原班次', async t => {
  const { app, db, get, put, staff, agenda, addClass } = await fixture(t);
  const day = addDays(date, 7);
  const weekly = { coachIds: [li.id, wang.id], weekdays: [weekday(date)], startMinutes: [780, 840] };
  const internal = { ...draft, date: day, coaches: [wang] };
  assert.equal((await put(randomUUID(), 0, internal, true)).statusCode, 200);
  const classes = () => db.prepare('SELECT * FROM class_sessions ORDER BY id').all();
  const initial = classes();
  conflict(await addClass(weekly));
  assert.deepEqual(classes(), initial);
  const templates = async () => (await get(mini + '/class-templates', staff)).json();
  assert.deepEqual(await templates(), []);
  assert.equal((await addClass({ ...weekly, startMinutes: [780] })).statusCode, 200);
  const before = classes(), plans = await templates();
  assert.equal(plans.length, 1);
  conflict(await app.inject({ method: 'PUT', url: mini + '/class-templates/' + plans[0].id, headers: staff,
    payload: { ...regular, ...weekly, enabled: true, requestKey: randomUUID() } }));
  assert.deepEqual(classes(), before);
  assert.deepEqual(await templates(), plans);
  const next = addDays(day, 7);
  conflict(await put(randomUUID(), 0, { ...internal, date: next,
    periods: [morning, { ...afternoon, start: '13:59' }] }, true));
  assert.deepEqual(await agenda(next), []);
  assert.equal((await agenda(day)).length, 2);
});

test('跨日补排周期课只跳过与内部训练冲突的时段，保留同日相邻课程', async t => {
  let now = new Date(dateAt(date, 480));
  const { addClass, put, get, coach } = await fixture(t, ':memory:', () => now);
  const day = addDays(date, 30);
  const plan = { coachIds: [li.id, wang.id], weekdays: [weekday(day)], startMinutes: [780, 840] };
  assert.equal((await addClass(plan)).statusCode, 200);
  assert.equal((await put(randomUUID(), 0, { ...draft, date: day, coaches: [wang] }, true)).statusCode, 200);
  now = new Date(dateAt(addDays(date, 1), 480));
  const url = coachPath + '?period=week&date=' + day + '&includeInternal=1';
  const actual = (await get(url, await coach(wang.id))).json<CoachSchedule>();
  assert.deepEqual(actual.lessons.filter(row => row.title === regular.title).map(row => row.startsAt), [dateAt(day, 780)]);
  assert.deepEqual(actual.internalTrainings?.map(row => row.startsAt), [dateAt(day, 660), dateAt(day, 840)]);
});
