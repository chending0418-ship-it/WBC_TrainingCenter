import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import sharp from 'sharp';
import { createApp } from '../src/app.ts';
import { openDatabase } from '../src/database.ts';
import { dateAt } from '../src/time.ts';
import type { TrainingNoticeClient } from '../src/training-notice.ts';

const base = '/wbctraining/admin/api';
const day = '2027-01-01';
const items = [{ title: '场上配合', details: ['练习外野打截。'] }];
const layer = await sharp({ create: { width: 2160, height: 1440, channels: 4, background: '#fffdf9' } })
  .png().toBuffer().then(buffer => buffer.toString('base64'));

async function fixture(context: TestContext, trainingNotice?: TrainingNoticeClient) {
  const dir = mkdtempSync(join(tmpdir(), 'wbc-notice-images-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  async function start() {
    const db = openDatabase(join(dir, 'demo.db'));
    const app = createApp(db, () => new Date(dateAt(day, 480)), { webAdminPassword: 'demo-only', trainingNotice });
    context.after(() => app.close());
    const login = await app.inject({ method: 'POST', url: base + '/session', payload: { password: 'demo-only' } });
    const headers = { authorization: 'Bearer ' + login.json().token };
    const save = (lessons: unknown[], image?: string, query = '') => app.inject({ method: 'POST',
      url: base + '/training-notices/save' + query, headers, payload: { lessons, layer: image } });
    const get = (revision: string, query = '') => app.inject({ headers, url: base + '/training-notices/layers/' + revision + query });
    const list = async () => (await app.inject({ headers, url: base + '/schedule?date=' + day })).json()
      .map((row: object) => ({ ...row, revision: '', items }));
    return { app, db, headers, save, get, list };
  }
  return { ...await start(), start };
}

test('Web 管理员保存的通知在重启后可直接下载，手改内容独立于排课', async context => {
  const { app, db, list, save, get, start } = await fixture(context);
  const [row] = await list();
  const count = () => db.prepare('SELECT count(*) AS n FROM training_notice_images').get()?.n;
  assert.equal((await app.inject({ method: 'POST', url: base + '/training-notices/save', payload: { lessons: [row] } })).statusCode, 401);
  assert.equal((await save([row], 'not an image')).statusCode, 400);
  assert.equal((await save([{ ...row, items: [] }], layer)).statusCode, 400);
  assert.equal(count(), 0);
  const first = await save([row], layer);
  assert.equal(first.statusCode, 200);
  const [revision] = first.json().revisions;
  assert.equal((await app.inject(base + '/training-notices/layers/' + revision)).statusCode, 401);
  const image = await get(revision);
  assert.match(String(image.headers['cache-control']), /no-store/);
  assert.equal((await sharp(image.rawPayload).metadata()).width, 2160);
  assert.equal((await save([{ ...row, revision }])).json().revisions[0], revision);
  assert.equal(count(), 1);
  assert.deepEqual((await list())[0], row);
  await app.close();
  const fresh = await start();
  const restored = await fresh.app.inject({ method: 'POST', url: base + '/training-notice/' + row.id,
    headers: fresh.headers, payload: row });
  assert.deepEqual(restored.json().items, items);
  assert.equal(restored.json().revision, revision);
  assert.deepEqual((await fresh.get(revision)).rawPayload, image.rawPayload);
});

test('新版换行仅重绘旧图，保留确认稿、核对提醒和模型缓存，旧标签页不影响新版图片', async context => {
  let calls = 0;
  const warning = '请核对训练分组。';
  const { db, app, headers, save, get, list } = await fixture(context, async () => {
    calls++;
    return { items, warning };
  });
  db.prepare('UPDATE class_sessions SET training_plan=? WHERE id=?').run('赛前合训', day + '-strength');
  const [row] = await list();
  const draft = async () => (await app.inject({ method: 'POST', url: base + '/training-notice/' + row.id,
    headers, payload: row })).json();
  assert.equal((await draft()).cached, false);
  const edited = { ...row, items: [{ title: 'minibaseball 赛前合训', details: [] }] };
  const [revision] = (await save([edited], layer)).json().revisions;
  const confirmed = { ...edited, revision };
  const legacy = await get(revision);
  const layout = '?layout=2';
  assert.equal(legacy.statusCode, 200);
  assert.equal((await get(revision, layout)).statusCode, 204);
  const updated = await sharp(Buffer.from(layer, 'base64')).negate().png().toBuffer();
  assert.deepEqual((await save([confirmed], updated.toString('base64'), layout)).json().revisions, [revision]);
  const current = await get(revision, layout);
  assert.equal(current.statusCode, 200);
  assert.notDeepEqual(current.rawPayload, legacy.rawPayload);
  assert.deepEqual((await save([confirmed], undefined, layout)).json().revisions, [revision]);
  assert.deepEqual((await save([confirmed], layer)).json().revisions, [revision]);
  assert.deepEqual((await get(revision, layout)).rawPayload, current.rawPayload);
  assert.deepEqual(await draft(), { items: edited.items, warning, revision, cached: true, saved: true });
  assert.equal(calls, 1);
});

test('改名和并发修改使旧图失效，禁止覆盖新稿或使用旧标题下载', async context => {
  const { list, save, db, get } = await fixture(context);
  const [row] = await list();
  const [revision] = (await save([row], layer)).json().revisions;
  const next = { ...row, revision, items: [{ title: '热身', details: [] }] };
  const [revised] = (await save([next], layer)).json().revisions;
  assert.notEqual(revised, revision);
  assert.equal((await save([{ ...row, revision }], layer)).statusCode, 409);
  assert.equal((await get(revision)).statusCode, 204);
  db.prepare('UPDATE class_sessions SET title=? WHERE id=?').run('元旦集训', row.id);
  assert.equal((await save([{ ...next, revision: revised }])).statusCode, 409);
  const [renamed] = await list();
  assert.equal(renamed.title, '元旦集训');
  assert.notEqual((await save([renamed], layer)).json().revisions[0], revised);
});

test('合并同日课按时段顺序保存，拒绝不同教练、重复或倒序，单节复用文案', async context => {
  const { list, save, db, get } = await fixture(context);
  assert.equal((await save(await list(), layer)).statusCode, 400);
  db.prepare('UPDATE class_sessions SET coach_id=? WHERE id=?').run('li', day + '-stability');
  const [am, pm] = await list();
  assert.equal((await save([am, am], layer)).statusCode, 400);
  assert.equal((await save([pm, am], layer)).statusCode, 400);
  const result = await save([am, pm], layer);
  const revisions = result.json().revisions;
  assert.equal(revisions.length, 2);
  assert.equal((await get(revisions.join('.'))).statusCode, 200);
  assert.equal((await get(revisions[0])).statusCode, 204);
  assert.equal((await save([{ ...am, revision: revisions[0] }], layer)).json().revisions[0], revisions[0]);
  assert.equal((await get(revisions[0])).statusCode, 200);
  assert.equal((await get(revisions.join('.'))).statusCode, 200);
});
