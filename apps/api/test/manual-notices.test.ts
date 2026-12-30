import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createApp } from '../src/app.ts';
import { openDatabase, seedDemo } from '../src/database.ts';

const web = '/wbctraining/admin/api';
const path = web + '/manual-notices';
const date = '2030-12-31';
const clock = () => new Date(date + 'T00:00:00Z');
const coaches = [{ id: 'li', name: '李晨' }, { id: 'wang', name: '王悦' }];
const times = [{ start: '09:00', end: '12:00' }, { start: '13:00', end: '16:00' }];
const trainingPlan = '训练原稿\n防守分组互换\n下午打击';
const morning = { ...times[0], items: [{ title: '互换练习', details: ['A组投手牵制', 'B组看投手离垒'] }] };
const afternoon = { ...times[1], items: [{ title: '开放式打击', details: [] }] };
const draft = {
  title: '元旦集训', date, venue: '三号打击道', coaches, trainingPlan, periods: [morning, afternoon],
  source: JSON.stringify({ trainingPlan, periods: times }), warning: '请核对安排。', edited: true, single: false
};

function home(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'wbc-manual-notices-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'test.sqlite');
}

async function fixture(t: TestContext, file = ':memory:') {
  const db = openDatabase(file);
  const password = 'test-manual-notice';
  const app = createApp(db, clock, { webAdminPassword: password });
  t.after(() => app.close());
  async function login() {
    const response = await app.inject({ method: 'POST', url: web + '/session', payload: { password } });
    return { authorization: 'Bearer ' + response.json().token };
  }
  const headers = await login();
  const get = (suffix = '', auth = headers) => app.inject({ url: path + suffix, headers: auth });
  const put = (id: string, revision: unknown = 0, value: unknown = draft, auth = headers) =>
    app.inject({ method: 'PUT', url: path + '/' + id, headers: auth, payload: { revision, draft: value } });
  return { app, db, login, headers, get, put };
}

test('版本 30 升级保留既有班次与通知，重复打开与重启后可继续编辑，所有版本只追加', async t => {
  const file = home(t);
  const prior = openDatabase(file);
  seedDemo(prior, clock());
  prior.exec(`INSERT INTO training_notice_drafts VALUES ('scheduled','hash','{}','now');
    DROP TABLE manual_training_notices;
    PRAGMA user_version=30;`);
  const classes = prior.prepare('SELECT * FROM class_sessions ORDER BY id').all();
  prior.close();
  const first = await fixture(t, file);
  assert.equal(first.db.prepare('PRAGMA user_version').get()?.user_version, 32);
  const id = randomUUID();
  const saved = await first.put(id);
  assert.equal(saved.statusCode, 200);
  assert.deepEqual(saved.json(), { id, draft, scheduled: false, revision: 1, updatedAt: clock().toISOString() });
  assert.equal(saved.headers['cache-control'], 'no-store');
  await first.app.close();
  const { get, put, db } = await fixture(t, file);
  const reopened = await get('/' + id);
  assert.equal(reopened.headers['cache-control'], 'no-store');
  assert.deepEqual(reopened.json(), saved.json());
  const edit = { ...draft, title: '元旦棒球训练', trainingPlan: '修订稿', periods: [afternoon], single: true };
  const updated = await put(id, 1, edit);
  assert.deepEqual(updated.json(), { id, draft: edit, scheduled: false, revision: 2, updatedAt: clock().toISOString() });
  assert.deepEqual((await get('/' + id)).json(), updated.json());
  assert.deepEqual(db.prepare('SELECT draft FROM manual_training_notices ORDER BY seq').all()
    .map(row => JSON.parse(String(row.draft))), [draft, edit]);
  assert.deepEqual(db.prepare('SELECT * FROM class_sessions ORDER BY id').all(), classes);
  assert.equal(db.prepare('SELECT draft FROM training_notice_drafts').get()?.draft, '{}');
  for (const sql of ['UPDATE manual_training_notices SET draft=\'{}\'', 'DELETE FROM manual_training_notices',
    'INSERT OR REPLACE INTO manual_training_notices SELECT * FROM manual_training_notices']) {
    assert.throws(() => db.exec(sql), /Append-only/);
  }
});

test('只允许已登录的 Web 俱乐部管理员读写，审计关联独立会话，不记录原稿或训练内容', async t => {
  const { app, db, get, put, login, headers } = await fixture(t);
  const id = randomUUID();
  const mini = await app.inject({ method: 'POST', url: '/api/admin/session',
    payload: { password: process.env.WBC_ADMIN_PASSWORD ?? 'wbc-demo-2026' } });
  const parent = await app.inject({ method: 'POST', url: '/api/dev/session', payload: { profile: 'parent' } });
  for (const token of ['', 'web.invalid', mini.json().token, parent.json().token]) {
    const auth = { authorization: 'Bearer ' + token };
    assert.equal((await get('', auth)).statusCode, 401);
    assert.equal((await get('/' + id, auth)).statusCode, 401);
    assert.equal((await put(id, 0, draft, auth)).statusCode, 401);
  }
  const before = db.prepare('SELECT count(*) AS n FROM business_changes').get()!.n;
  await put(id);
  const second = await login();
  await put(id, 1, { ...draft, venue: '一号场地' }, second);
  await app.inject({ method: 'DELETE', url: web + '/session', headers });
  assert.equal((await get('/' + id)).statusCode, 401);
  assert.equal((await get('/' + id, second)).json().revision, 2);
  const changes = db.prepare(`SELECT b.*,o.actor,o.session_ref,e.route FROM business_changes b
    JOIN change_origins o ON o.change_id=b.id JOIN operation_events e ON e.request_id=o.request_id AND e.phase='finish'
    WHERE b.id>? ORDER BY b.id`).all(before);
  assert.deepEqual([...new Set(changes.map(c => c.table_name))], ['manual_training_notices', 'audit_logs']);
  assert.equal(changes.length, 4);
  const versions = changes.filter(c => c.table_name === 'manual_training_notices');
  assert.ok(versions.every(c => c.actor === 'web-admin' && c.session_ref && String(c.route).endsWith('/manual-notices/:id')));
  assert.notEqual(versions[0].session_ref, versions[1].session_ref);
  assert.deepEqual(versions.map(c => JSON.parse(String(c.current)).revision), [1, 2]);
  const logs = [changes, db.prepare('SELECT * FROM operation_events').all(), db.prepare('SELECT * FROM audit_logs').all()];
  assert.doesNotMatch(JSON.stringify(logs), /元旦集训|三号打击道|训练原稿|互换练习|王悦|请核对安排/);
});

test('重复提交返回既有版本，两个会话同时修改不会覆盖已保存内容', async t => {
  const { login, get, put, db } = await fixture(t);
  const other = await login(), id = randomUUID();
  const a = await put(id);
  assert.deepEqual((await put(id)).json(), a.json());
  assert.deepEqual((await put(id, 1)).json(), a.json());
  const conflict = await put(id, 0, { ...draft, venue: '未保存位置' });
  assert.equal(conflict.statusCode, 409);
  assert.equal(conflict.json().code, 'MANUAL_NOTICE_CHANGED');
  const res = await Promise.all([put(id, 1, { ...draft, title: '甲' }), put(id, 1, { ...draft, title: '乙' }, other)]);
  assert.deepEqual(res.map(r => r.statusCode).sort(), [200, 409]);
  const saved = res.find(r => r.statusCode === 200)!.json();
  assert.equal(saved.revision, 2);
  assert.deepEqual((await get('/' + id, other)).json(), saved);
  assert.deepEqual((await put(id, 1, saved.draft, other)).json(), saved);
  assert.equal((await put(id, 3, saved.draft)).statusCode, 409);
  assert.equal((await put(id, 1, draft)).statusCode, 409);
  assert.equal(db.prepare('SELECT count(*) AS n FROM manual_training_notices').get()?.n, 2);
  assert.equal(db.prepare("SELECT count(*) AS n FROM audit_logs WHERE action LIKE 'MANUAL_NOTICE_%'").get()?.n, 2);
});

test('分页按最近修改的顺序且每条仅出现一次，时间相同或翻页期间有新增也不会重复，摘要不含原稿或项目', async t => {
  const { get, put } = await fixture(t);
  assert.deepEqual((await get()).json(), { items: [], nextCursor: null });
  const ids = Array.from({ length: 21 }, () => randomUUID());
  for (const id of ids) assert.equal((await put(id)).statusCode, 200);
  await put(ids[0], 1, { ...draft, title: '修改后' });
  const initial = await get();
  assert.equal(initial.headers['cache-control'], 'no-store');
  assert.doesNotMatch(initial.body, /trainingPlan|source|items":\[\{"title":"互换|训练原稿|互换练习|warning/);
  const first = initial.json();
  assert.equal(first.items.length, 10);
  assert.deepEqual(first.items[0], { id: ids[0], title: '修改后', date, venue: draft.venue,
    coaches, periods: times, scheduled: false, revision: 2, updatedAt: clock().toISOString() });
  assert.equal(typeof first.nextCursor, 'string');
  await put(randomUUID());
  const second = (await get('?cursor=' + first.nextCursor)).json();
  const third = (await get('?cursor=' + second.nextCursor)).json();
  assert.equal(second.items.length, 10);
  assert.equal(third.items.length, 1);
  assert.equal(third.nextCursor, null);
  assert.deepEqual([...first.items, ...second.items, ...third.items].map(r => r.id), [ids[0], ...ids.slice(1).reverse()]);
});

test('仅接受系统教练及其真实姓名，保留已保存的姓名快照，停用后不能新选', async t => {
  const { db, put, get } = await fixture(t);
  const id = randomUUID();
  await put(id);
  db.exec("UPDATE coaches SET name='李新' WHERE id='li'; UPDATE coaches SET enabled=0 WHERE id='wang'");
  assert.deepEqual((await get('/' + id)).json().draft.coaches, coaches);
  assert.deepEqual((await put(id, 1, { ...draft, venue: '另一场地' })).json().draft.coaches, coaches);
  for (const roster of [[coaches[0]], [coaches[1]], [{id:'li',name:'伪造'}], [{id:'不存在',name:'王悦'}]]) {
    assert.equal((await put(randomUUID(), 0, { ...draft, coaches: roster })).statusCode, 400);
  }
  assert.equal((await put(id, 2, { ...draft, coaches: [{ id: 'li', name: '伪造' }] })).statusCode, 400);
  assert.equal((await put(id, 2, { ...draft, coaches: [{ id: 'li', name: '李新' }] })).statusCode, 200);
  assert.equal((await put(id, 3, { ...draft, coaches: [{ id: 'li', name: '李新' }, coaches[1]] })).statusCode, 400);
});

test('校验编号、游标、日期、时段、原稿和编辑字段，完成稿按通知版式过滤空行', async t => {
  const { get, put } = await fixture(t);
  const id = randomUUID();
  assert.equal((await get('/' + id)).statusCode, 404);
  assert.equal((await put(id, 1)).json().code, 'MANUAL_NOTICE_NOT_FOUND');
  assert.equal((await get('/bad')).statusCode, 400);
  assert.equal((await put('bad')).statusCode, 400);
  for (const v of ['1', null, -1, 1.5, Number.MAX_SAFE_INTEGER])
    assert.equal((await put(id, v)).statusCode, 400);
  for (const cursor of ['0', '', '-1', '1.4', 'a', '1&cursor=2', '9007199254740992'])
    assert.equal((await get('?cursor=' + cursor)).json().code, 'INVALID_CURSOR');
  const item = { title: '打击训练', details: ['训练'] };
  const periodErrors = [
    [], [morning, afternoon, afternoon], [afternoon, morning], [morning, { ...afternoon, start: '11:59' }],
    [{ ...morning, start: '09:65' }], [{ ...morning, end: '09:00' }], [{ ...morning, items: [] }],
    [{ ...morning, items: Array(9).fill(item) }], ...[{ title: ' ' }, { title: '项'.repeat(19) }, { details: [null] },
      { details: ['过'.repeat(61)] }, { details: ['含\n换行'] }, { details: Array(4).fill('说明') }]
      .map(patch => [{ ...morning, items: [{ ...item, ...patch }] }])
  ];
  for (const patch of [
    { title: '' }, { title: '题'.repeat(51) }, { date: '2030-02-29' }, { date: '1899-01-01' },
    { venue: 'a\nb' }, { venue: '地'.repeat(51) }, { trainingPlan: '文'.repeat(5001) }, { single: 0 },
    { edited: null }, { warning: '请'.repeat(201) }, { source: 'bad' }, { source: 'x'.repeat(12001) },
    { source: JSON.stringify({ trainingPlan, periods: [] }) }, { coaches: [] }, { coaches: [coaches[0], coaches[0]] },
    ...periodErrors.map(periods => ({ periods }))
  ]) {
    assert.equal((await put(id, 0, { ...draft, ...patch })).statusCode, 400, JSON.stringify(patch).slice(0, 90));
  }
  const rawPlan = '长'.repeat(5000);
  const source = JSON.stringify({ trainingPlan: rawPlan, periods: times });
  const response = await put(id, 0, { ...draft, trainingPlan: rawPlan, source, extra: 'discard',
    periods: [{ ...morning, items: [{ title: '  打击训练 ', details: [' 训练 ', '', ' ', ''] }] }] });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json().draft, { ...draft, trainingPlan: rawPlan, source, periods: [{ ...morning, items: [item] }] });
});
