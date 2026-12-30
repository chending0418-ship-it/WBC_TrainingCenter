import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createApp } from '../src/app.ts';
import { openDatabase } from '../src/database.ts';
import { dateAt } from '../src/time.ts';
import { trainingNoticeClient, type TrainingNoticeClient } from '../src/training-notice.ts';

const web = '/wbctraining/admin/api';
const url = web + '/training-notices/organize';
const date = '2030-12-31';
const periods = [{ start: '09:00', end: '12:00' }, { start: '13:00', end: '16:00' }];
const trainingPlan = `1月1号
U10训练计划
1. 热身+传球+快到手 30mins
2. 防守训练 150mins
内容1（AB组互换）
A组（徐教练）投手牵制30mins+30mins
B组（张教练）看投手离垒+跑垒30mins+30mins
A组（徐教练）：投手抓触击球20mins+20mins
B组（张教练）：外场教练棒+打截20mins +20mins
内容2
全场配合 50mins
下午
开放式打击 180mins
1、触击球
2、强分触击
3、正常打击
4、投手投球打击`;
const morning = { items: [
  { title: '热身、传球、快到手', details: [] },
  { title: '防守训练分组互换', details: ['A组（徐教练）投手牵制', 'B组（张教练）看投手离垒、跑垒'] },
  { title: '第二轮分组互换', details: ['A组（徐教练）投手抓触击球', 'B组（张教练）外场教练棒、打截'] },
  { title: '全场配合', details: [] }
] };
const afternoon = { items: [{ title: '开放式打击', details: ['触击球、强分触击、正常打击、投手投球打击'] }] };
const result = { sections: [morning, afternoon], warning: '' };
const response = (value: unknown) => Response.json({ status: 'completed', output: [
  { type: 'reasoning' },
  { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify(value) }] }
] });

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(ready => { resolve = ready; });
  return { promise, resolve };
}

async function fixture(t: TestContext, trainingNotice?: TrainingNoticeClient) {
  let now = Date.parse(dateAt(date, 480));
  const db = openDatabase(':memory:');
  const app = createApp(db, () => new Date(now), { trainingNotice, webAdminPassword: 'notice-password' });
  t.after(() => app.close());
  const login = await app.inject({ method: 'POST', url: web + '/session', payload: { password: 'notice-password' } });
  const headers = { authorization: 'Bearer ' + login.json().token };
  const post = (patch = {}) => app.inject({ method: 'POST', url, headers, payload: { trainingPlan, periods, ...patch } });
  return { app, db, headers, post, advance: (ms: number) => { now += ms; } };
}

test('手动通知仅限 Web 管理员，全篇只整理一次，不重复计算并行组与大项，不写排课或整理稿', async t => {
  const calls: RequestInit[] = [];
  const { app, db, post } = await fixture(t, trainingNoticeClient('private-test-key', 'low', async (endpoint, init) => {
    assert.equal(endpoint, 'https://api.hiok.ai/v1/responses');
    calls.push(init!);
    return response(result);
  }));
  const mini = await app.inject({ method: 'POST', url: '/api/admin/session',
    payload: { password: process.env.WBC_ADMIN_PASSWORD ?? 'wbc-demo-2026' } });
  const parent = await app.inject({ method: 'POST', url: '/api/dev/session', payload: { profile: 'parent' } });
  for (const token of ['', mini.json().token, parent.json().token, 'web.invalid']) {
    const res = await app.inject({ method: 'POST', url, payload: { trainingPlan, periods },
      headers: { authorization: 'Bearer ' + token } });
    assert.equal(res.statusCode, 401);
  }
  assert.equal(calls.length, 0);
  const before = db.prepare('SELECT count(*) AS n FROM business_changes').get();
  const res = await post({ title: '额外标题', venue: '额外场地', periods: periods.map(p => ({ ...p, notes: '内部备注' })) });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.deepEqual(res.json(), { ...result, cached: false });
  assert.deepEqual((await post({ trainingPlan: '  ' + trainingPlan.replaceAll('\n', '\r\n') + '\n' })).json(),
    { ...result, cached: true });
  assert.equal(calls.length, 1);
  const request = JSON.parse(String(calls[0].body));
  assert.equal(request.store, false);
  assert.equal(request.model, 'gpt-6.3-astra');
  assert.equal(request.reasoning.effort, 'low');
  assert.deepEqual(JSON.parse(request.input[1].content), { trainingPlan, periods });
  assert.doesNotMatch(String(calls[0].body), /额外标题|额外场地|内部备注|private-test-key/);
  assert.deepEqual(db.prepare('SELECT count(*) AS n FROM business_changes').get(), before);
  for (const table of ['training_notice_drafts', 'training_notice_edits', 'training_notice_images']) {
    assert.equal(db.prepare('SELECT count(*) AS n FROM ' + table).get()?.n, 0);
  }
  const events = db.prepare("SELECT * FROM operation_events WHERE route LIKE '%training-notices/organize'").all();
  assert.ok(events.some(row => row.actor === 'web-admin' && row.status === 200));
  assert.doesNotMatch(JSON.stringify(events), /private-test-key|30mins|徐教练|开放式打击/);
});

test('只接受 1 到 2 个同日有序不重叠时段，支持 5000 字中文原稿', async t => {
  let calls = 0;
  const { post } = await fixture(t, trainingNoticeClient('test', 'none', async () => {
    calls++;
    return response({ sections: [morning], warning: '' });
  }));
  const p = periods[0];
  for (const bad of [null, {}, [], [...periods, p], [null], [periods[1], p], [p, { start: '11:59', end: '12:40' }],
    [{ ...p, start: '9:00' }], [{ ...p, start: '08:60' }], [{ ...p, start: 0 }], [{ ...p, end: '24:01' }],
    [{ ...p, end: '09:00' }], [{ ...p, end: '08:59' }], [{ ...p, end: '12:00:00' }]]) {
    assert.equal((await post({ periods: bad })).statusCode, 400);
  }
  for (const plan of [null, {}, '\r\n  ', '打'.repeat(5001)]) {
    assert.equal((await post({ trainingPlan: plan })).statusCode, 400);
  }
  assert.equal(calls, 0);
  const res = await post({ trainingPlan: '打'.repeat(5000), periods: [p] });
  assert.deepEqual(res.json(), { sections: [morning], warning: '', cached: false });
  assert.equal(calls, 1);
});

test('手动通知共享在途请求，变更时段或原稿再整理，失败与登出不返回也不缓存旧稿', async t => {
  const started = deferred(), gate = deferred(), retryStarted = deferred(), retryGate = deferred();
  let calls = 0;
  const { post, app, headers } = await fixture(t, trainingNoticeClient('test', 'none', async () => {
    calls++;
    if (calls === 1) { started.resolve(); await gate.promise; }
    if (calls === 4) { retryStarted.resolve(); await retryGate.promise; }
    return response(result);
  }));
  const requests = Promise.all([post(), post()]);
  await started.promise;
  await new Promise(resolve => setImmediate(resolve));
  gate.resolve();
  const replies = await requests;
  assert.equal(calls, 1);
  assert.deepEqual(replies.map(r => r.json().cached).sort(), [false, true]);
  assert.equal((await post({ periods: [periods[0], { start: '12:00', end: '15:00' }] })).json().cached, false);
  assert.equal((await post({ trainingPlan: trainingPlan + '练' })).json().cached, false);
  assert.equal(calls, 3);
  const pending = post({ trainingPlan: '调整' + trainingPlan }).then(r => r);
  await retryStarted.promise;
  await app.inject({ method: 'DELETE', url: web + '/session', headers });
  retryGate.resolve();
  const expired = await pending;
  assert.equal(expired.statusCode, 401);
  assert.doesNotMatch(expired.body, /投手牵制/);
  assert.equal((await post()).statusCode, 401);
  const login = await app.inject({ method: 'POST', url: web + '/session', payload: { password: 'notice-password' } });
  headers.authorization = 'Bearer ' + login.json().token;
  assert.equal((await post({ trainingPlan: '调整' + trainingPlan })).json().cached, false);
  assert.equal(calls, 5);
});

test('手动与排课共用调用额度，失败不收录，超限后可读已有稿件，缓存有界', async t => {
  let calls = 0;
  const client = trainingNoticeClient('secret', 'none', async () => {
    calls++;
    return calls === 1 ? new Response('secret', { status: 502 }) : response(result);
  });
  const { app, post, headers, db, advance } = await fixture(t, client);
  const failed = await post();
  assert.equal(failed.statusCode, 502);
  assert.doesNotMatch(failed.body, /secret|30mins/);
  assert.equal((await post()).json().cached, false);
  for (let i = 0; i < 10; i++) assert.equal((await post({ trainingPlan: String(i) })).statusCode, 200);
  assert.equal((await post({ trainingPlan: '其他计划' })).statusCode, 429);
  assert.equal((await post()).json().cached, true);
  const id = date + '-strength';
  db.prepare('UPDATE class_sessions SET training_plan=? WHERE id=?').run(trainingPlan, id);
  const schedule = await app.inject({ url: web + '/schedule?date=' + date, headers });
  const scheduled = await app.inject({ method: 'POST', url: web + '/training-notice/' + id, headers,
    payload: schedule.json()[0] });
  assert.equal(scheduled.statusCode, 429);
  assert.equal(calls, 12);
  for (let i = 10; i < 64; i++) {
    if ((i - 10) % 12 === 0) advance(60_000);
    assert.equal((await post({ trainingPlan: String(i) })).json().cached, false);
  }
  assert.equal((await post()).json().cached, false);
});

test('无模型时可手动填写，模型只返回部分内容须明确提醒，错误结构不采纳', async t => {
  const noModel = await fixture(t, async () => ({ items: [], warning: '' }));
  assert.equal((await noModel.post()).json().code, 'NOTICE_UNAVAILABLE');
  const partial = { sections: [morning, { items: [] }], warning: '下午缺少项目，请核对。' };
  const client = trainingNoticeClient('test', undefined, async () => response(partial));
  assert.deepEqual(await client.organize(trainingPlan, periods), partial);
  const item = afternoon.items[0];
  for (const invalid of [
    {}, { ...partial, warning: '' }, { ...result, sections: [morning] },
    { ...result, sections: [{ items: [] }, { items: [] }], warning: '无项目' },
    { ...result, extra: [] }, { ...result, sections: [{ ...morning, extra: '场地' }, afternoon] },
    { ...result, sections: [morning, { items: Array(9).fill(item) }] },
    { ...result, warning: '核'.repeat(201) }, { ...result, warning: null },
    ...[{ ...item, source: '不应返回' }, { ...item, title: '训练\n安排' }, { ...item, title: '打'.repeat(19) },
      { ...item, details: ['项'.repeat(61)] }, { ...item, details: ['1', '2', '3', '4'] }, { ...item, details: [null] }]
      .map(value => ({ ...result, sections: [morning, { items: [value] }] }))
  ]) {
    const invalidClient = trainingNoticeClient('test', 'none', async () => response(invalid));
    await assert.rejects(invalidClient.organize(trainingPlan, periods), { code: 'NOTICE_FAILED' });
  }
});
