import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app.ts';
import { openDatabase } from '../src/database.ts';
import { dateAt } from '../src/time.ts';
import { trainingNoticeClient, verifyNoticeSnapshot, type TrainingNoticeClient } from '../src/training-notice.ts';

const date = '2030-12-31';
const id = date + '-strength';
const web = '/wbctraining/admin/api';
const path = web + '/training-notice/' + id;
const plan = '热身➕传接球30mins\n夹杀、接滚地球 30mins';
const result = {
  items: [{ title: '热身传接球', details: [] }, { title: '分组基本功', details: ['分组练习夹杀、接滚地球。'] }],
  warning: '请确认分组。'
};
const response = (value: unknown) => Response.json({ status: 'completed', output: [
  { type: 'reasoning' },
  { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify(value) }] }
] });

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(ready => { resolve = ready; });
  return { promise, resolve };
}

async function fixture(context: TestContext, trainingNotice?: TrainingNoticeClient, file = ':memory:') {
  let now = Date.parse(dateAt(date, 480));
  const db = openDatabase(file);
  const app = createApp(db, () => new Date(now), { trainingNotice, webAdminPassword: 'notice-password' });
  context.after(() => app.close());
  const login = await app.inject({ method: 'POST', url: web + '/session', payload: { password: 'notice-password' } });
  const headers = { authorization: 'Bearer ' + login.json().token };
  db.prepare('UPDATE class_sessions SET training_plan=? WHERE id=?').run(plan, id);
  db.prepare('INSERT INTO class_extra_coaches(class_id,coach_id,position) VALUES (?,?,1)').run(id, 'wang');
  const schedule = await app.inject({ url: web + '/schedule?date=' + date, headers });
  const { title, trainingPlan, startsAt, endsAt, coachName, venue } = schedule.json()[0];
  const body = { title, trainingPlan, startsAt, endsAt, coachName, venue };
  const post = (patch = {}) => app.inject({ method: 'POST', url: path, headers, payload: { ...body, ...patch } });
  return { db, app, headers, body, post, advance: (ms: number) => { now += ms; } };
}

test('仅 Web 管理员可整理。只向模型发送本节原稿和时长，保留核对提醒，不记录敏感正文', async context => {
  const calls: { url: string; init?: RequestInit }[] = [];
  const client = trainingNoticeClient('private-test-key', undefined, async (url, init) => {
    calls.push({ url: String(url), init });
    return response({ ...result, venue: '错误场地', attendees: ['无关名单'] });
  });
  const { db, app, body, post } = await fixture(context, client);
  assert.equal(body.coachName, '李晨、王悦');
  const mini = await app.inject({ method: 'POST', url: '/api/admin/session',
    payload: { password: process.env.WBC_ADMIN_PASSWORD ?? 'wbc-demo-2026' } });
  const parent = await app.inject({ method: 'POST', url: '/api/dev/session', payload: { profile: 'parent' } });
  for (const token of ['', mini.json().token, parent.json().token, 'web.wrong']) {
    const res = await app.inject({ method: 'POST', url: path, payload: body, headers: { authorization: 'Bearer ' + token } });
    assert.equal(res.statusCode, 401);
  }
  assert.equal(calls.length, 0);
  const before = db.prepare('SELECT count(*) AS n FROM business_changes').get();
  const res = await post({ notes: '无关文字' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { ...result, cached: false, revision: '' });
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.equal(call.url, 'https://api.hiok.ai/v1/responses');
  assert.equal(call.init?.method, 'POST');
  assert.equal(call.init?.redirect, 'error');
  assert.ok(call.init?.signal instanceof AbortSignal);
  assert.equal(new Headers(call.init?.headers).get('Authorization'), 'Bearer private-test-key');
  const request = JSON.parse(String(call.init?.body));
  assert.equal(request.model, 'gpt-6.3-astra');
  assert.deepEqual(request.reasoning, { effort: 'none' });
  assert.equal(request.store, false);
  assert.deepEqual(JSON.parse(request.input[1].content), { trainingPlan: plan, durationMinutes: 60 });
  assert.ok(!String(call.init?.body).includes(body.title));
  assert.doesNotMatch(call.init?.body as string, /李晨|王悦|训练室 A|陈同学|无关文字|private-test-key/);
  assert.deepEqual(db.prepare('SELECT count(*) AS n FROM business_changes').get(), before);
  const events = db.prepare("SELECT * FROM operation_events WHERE route LIKE '%training-notice%'").all();
  assert.ok(events.some(row => row.actor === 'web-admin' && row.status === 200));
  assert.doesNotMatch(JSON.stringify(events), /private-test-key|传接球30mins|请确认分组/);
});

test('旧课表、已删除、空计划和未配置服务均不发起推理', async context => {
  const { post, db } = await fixture(context);
  assert.equal((await post()).json().code, 'NOTICE_UNAVAILABLE');
  for (const key of ['title', 'trainingPlan', 'startsAt', 'endsAt', 'coachName', 'venue']) {
    const res = await post({ [key]: '不同' });
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().code, 'NOTICE_STALE');
  }
  db.prepare("UPDATE class_sessions SET training_plan='' WHERE id=?").run(id);
  assert.deepEqual((await post({ trainingPlan: '' })).json(), { items: [], warning: '', revision: '' });
  db.prepare('UPDATE class_sessions SET deleted_at=? WHERE id=?').run(dateAt(date, 481), id);
  assert.equal((await post({ trainingPlan: '' })).json().code, 'NOTICE_STALE');
});

test('重复点击共用在途请求，课表变化须重新核验，只有原稿或时长改变才重新整理', async context => {
  const gate = deferred();
  const started = deferred();
  let calls = 0;
  const { post, db, advance } = await fixture(context, async () => {
    calls++; started.resolve(); await gate.promise; return result;
  });
  const first = post().then(r => r.json());
  const second = post().then(r => r.json());
  await started.promise;
  await new Promise(resolve => setImmediate(resolve));
  gate.resolve();
  const replies = await Promise.all([first, second]);
  assert.equal(calls, 1);
  assert.deepEqual(replies.map(r => r.cached).sort(), [false, true]);
  assert.ok(replies.every(r => r.warning === result.warning));
  advance(90 * 60_000);
  db.prepare('UPDATE class_sessions SET capacity=5 WHERE id=?').run(id);
  assert.equal((await post()).json().cached, true);
  assert.equal(calls, 1);
  db.prepare('UPDATE class_sessions SET title=?,venue=?,starts_at=?,ends_at=? WHERE id=?')
    .run('新课名', '新场地', dateAt(date, 780), dateAt(date, 840), id);
  db.prepare('DELETE FROM class_extra_coaches WHERE class_id=?').run(id);
  assert.equal((await post()).statusCode, 409);
  const moved = { title: '新课名', venue: '新场地', coachName: '李晨', startsAt: dateAt(date, 780), endsAt: dateAt(date, 840) };
  assert.equal((await post(moved)).json().cached, true);
  assert.equal(calls, 1);
  moved.endsAt = dateAt(date, 870);
  db.prepare('UPDATE class_sessions SET ends_at=? WHERE id=?').run(moved.endsAt, id);
  assert.equal((await post(moved)).json().cached, false);
  assert.equal(calls, 2);
  db.prepare('UPDATE class_sessions SET training_plan=? WHERE id=?').run('打击训练', id);
  assert.equal((await post({ ...moved, trainingPlan: '打击训练' })).json().cached, false);
  assert.equal(calls, 3);
  const saved = db.prepare('SELECT * FROM training_notice_drafts').all();
  assert.equal(saved.length, 3);
  assert.doesNotMatch(JSON.stringify(saved), /传接球30mins|李晨|新场地|新课名/);
});

test('重启并重新登录后仍能直接取回原文案，不需要模型密钥', async context => {
  const folder = mkdtempSync(join(tmpdir(), 'wbc-notice-'));
  const file = join(folder, 'training.sqlite');
  const original = await fixture(context, async () => result, file);
  try {
    assert.equal((await original.post()).json().cached, false);
    await original.app.close();
    const next = createApp(openDatabase(file), () => new Date(dateAt(date, 490)),
      { demo: false, webAdminPassword: 'notice-password' });
    try {
      const login = await next.inject({ method: 'POST', url: web + '/session', payload: { password: 'notice-password' } });
      const headers = { authorization: 'Bearer ' + login.json().token };
      const saved = await next.inject({ method: 'POST', url: path, headers, payload: original.body });
      assert.deepEqual(saved.json(), { ...result, cached: true, revision: '' });
    } finally {
      await next.close();
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('模型等待期间排课变化或 Web 管理员退出，旧请求不返回内容', async context => {
  for (const logout of [false, true]) {
    const started = deferred();
    const gate = deferred();
    const { app, db, headers, post } = await fixture(context, async () => {
      started.resolve(); await gate.promise; return result;
    });
    const pending = post().then(r => r);
    await started.promise;
    if (logout) await app.inject({ method: 'DELETE', url: web + '/session', headers });
    else db.prepare("UPDATE class_sessions SET training_plan='改为打击' WHERE id=?").run(id);
    gate.resolve();
    const res = await pending;
    assert.equal(res.statusCode, logout ? 401 : 409);
    assert.doesNotMatch(res.body, /分组基本功/);
  }
});

test('上游出错不会泄漏错误内容、自动重试或缓存失败，限流后可恢复', async context => {
  let calls = 0;
  const client = trainingNoticeClient('test-secret', 'low', async () => {
    calls++;
    if (calls === 13) return response(result);
    return new Response('test-secret', { status: 502 });
  });
  const { post, advance } = await fixture(context, client);
  for (let i = 1; i <= 12; i++) {
    const res = await post();
    assert.equal(res.statusCode, 502);
    assert.equal(res.json().code, 'NOTICE_FAILED');
    assert.doesNotMatch(res.body, /test-secret/);
    assert.equal(calls, i);
  }
  assert.equal((await post()).statusCode, 429);
  assert.equal(calls, 12);
  advance(60_000);
  assert.equal((await post()).statusCode, 200);
  assert.equal(calls, 13);
});

test('不接受非预期的模型输出，限制数量、长度和换行', async () => {
  const item = { title: '打击训练', details: [] };
  for (const invalid of [
    {}, { ...result, items: [] }, { ...result, items: Array(9).fill(item) },
    { ...result, items: [{ ...item, title: '练'.repeat(19) }] },
    { ...result, items: [{ ...item, details: ['练'.repeat(61)] }] },
    { ...result, items: [{ ...item, details: ['分组\n训练'] }] },
    { ...result, items: [{ ...item, details: Array(4).fill('练习') }] },
    { ...result, warning: '查'.repeat(201) }
  ]) {
    const client = trainingNoticeClient('test', 'low', async () => response(invalid));
    await assert.rejects(client(plan, 60), { code: 'NOTICE_FAILED' });
  }
});

test('空计划也能取回已确认稿，课表更改后不沿用旧稿', async context => {
  const { body, db, post } = await fixture(context);
  const items = [{ title: '手工安排', details: [] }];
  db.prepare("UPDATE class_sessions SET training_plan='' WHERE id=?").run(id);
  const { fingerprint } = verifyNoticeSnapshot(db, id, { ...body, trainingPlan: '' });
  db.prepare('INSERT INTO training_notice_edits VALUES (?,?,?,?)').run(id, fingerprint, JSON.stringify(items), 'rev1');
  const saved = await post({ trainingPlan: '' });
  assert.deepEqual(saved.json(), { items, warning: '', saved: true, cached: true, revision: 'rev1' });
  db.prepare("UPDATE class_sessions SET venue='新地点' WHERE id=?").run(id);
  const fresh = await post({ trainingPlan: '', venue: '新地点' });
  assert.deepEqual(fresh.json(), { items: [], warning: '', revision: '' });
});

test('整理期间管理员确认的版本优先于模型内容，保留核对提示', async context => {
  const started = deferred();
  const gate = deferred();
  let count = 0;
  const { db, body, post } = await fixture(context, async () => {
    count++;
    started.resolve();
    await gate.promise;
    return result;
  });
  const pending = post().then(r => r.json());
  await started.promise;
  const items = [{ title: '教练调整', details: [] }];
  const { fingerprint } = verifyNoticeSnapshot(db, id, body);
  db.prepare('INSERT INTO training_notice_edits VALUES (?,?,?,?)').run(id, fingerprint, JSON.stringify(items), 'rev2');
  gate.resolve();
  const expected = { items, warning: result.warning, saved: true, cached: true, revision: 'rev2' };
  assert.deepEqual(await pending, expected);
  assert.deepEqual((await post()).json(), expected);
  db.prepare('UPDATE class_sessions SET title=? WHERE id=?').run('换课名', id);
  assert.deepEqual((await post({ title: '换课名' })).json(), { ...result, cached: true, revision: '' });
  assert.equal(count, 1);
});

test('未配置和上游失败时仍显示时长核对提醒，模型成功时合并其他提醒', async context => {
  const trainingPlan = '传接球 30mins，跑垒 30分钟，打击 1 小时';
  const extra = '排课 60 分钟，分项合计 120 分钟，超出 60 分钟，请核对。';
  for (const status of [503, 502, 200]) {
    const client = status === 503 ? undefined : trainingNoticeClient('test-key', 'none', async () =>
      status === 502 ? new Response(null, { status }) : response({ ...result, warning: '安排超出一小时。请确认分组。' }));
    const { post, db } = await fixture(context, client);
    db.prepare('UPDATE class_sessions SET training_plan=? WHERE id=?').run(trainingPlan, id);
    const res = await post({ trainingPlan });
    assert.equal(res.statusCode, status);
    if (status === 200) {
      assert.equal(res.json().warning, extra + '请确认分组。');
      assert.deepEqual((await post({ trainingPlan })).json(), { ...res.json(), cached: true });
    } else {
      assert.equal(res.json().code, status === 503 ? 'NOTICE_UNAVAILABLE' : 'NOTICE_FAILED');
      assert.ok(res.json().message.startsWith(extra));
      assert.equal(db.prepare('SELECT count(*) AS n FROM training_notice_drafts').get()?.n, 0);
    }
  }
});
