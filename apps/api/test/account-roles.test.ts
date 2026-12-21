import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApp } from '../src/app.ts';
import { openDatabase } from '../src/database.ts';

type Account = { id: string; displayName: string | null; coachId: string | null; wechatIdHint: string };
type Result = { rows: Account[]; hasNext: boolean };

test('用户管理以当前小程序的登录账号为准，双端筛选与队员关联、归档状态无关', async t => {
  const db = openDatabase(':memory:');
  const app = createApp(db);
  t.after(() => app.close());
  db.exec(`UPDATE coaches SET name='吴鹏' WHERE id='li';
    INSERT INTO users VALUES ('only-coach'),('other-app'),('never-signed-in');
    INSERT INTO wechat_accounts(user_id,app_id,open_id,is_parent,is_admin,coach_id) VALUES
      ('only-coach','','coach-user-X123',0,0,'li'), ('new-parent','','empty-account-Y234',1,0,NULL),
      ('parent','','guardian-A321',1,1,'wang'), ('other-app','external','outside-Z341',1,0,NULL);
    INSERT INTO parent_display_names VALUES ('parent','CoachQ');
    INSERT INTO parent_players VALUES ('parent','other-parent','LINK','APPROVED','rev','2026-01-01');`);
  const endpoints = ['/api/admin', '/wbctraining/admin/api'];
  const sessions = await Promise.all(endpoints.map(async base => {
    const res = await app.inject({ method: 'POST', url: base + '/session',
      payload: { password: process.env.WBC_ADMIN_PASSWORD || 'wbc-demo-2026' } });
    const headers = { authorization: 'Bearer ' + res.json().token };
    return async (params = '', expected = 200) => {
      const result = await app.inject({ url: base + '/account-roles?page=1' + params, headers });
      assert.equal(result.statusCode, expected);
      return result.json<Result>().rows;
    };
  }));
  const before = await sessions[0]();
  assert.deepEqual(before.map(r => r.id).sort(), ['new-parent','only-coach','parent']);
  assert.equal(before.find(r => r.id === 'new-parent')?.displayName, null);
  assert.ok(!JSON.stringify(before).includes('coach-user-'));
  db.exec("UPDATE players SET archived_at='2026-12-21' WHERE id='parent'");
  for (const search of sessions) {
    assert.deepEqual(await search(), before);
    assert.deepEqual((await search('&role=coach')).map(r => r.id).sort(), ['only-coach','parent']);
    assert.deepEqual((await search('&role=admin')).map(r => r.id), ['parent']);
    assert.deepEqual((await search('&role=parent')).map(r => r.id).sort(), ['new-parent','parent']);
    for (const term of ['吴鹏','Peng','wupeng','X123']) {
      const rows = await search('&q=' + encodeURIComponent(term));
      assert.deepEqual(rows.map(r => r.displayName), ['吴鹏']);
    }
    assert.deepEqual((await search('&q=coachq')).map(r => r.displayName), ['王悦（CoachQ）']);
    assert.deepEqual(await search('&q=' + encodeURIComponent('张同学')), []);
    assert.deepEqual(await search('&role=admin&q=Peng'), []);
    await search('&role=invalid', 400);
  }
});

test('用户管理按角色与姓名过滤后分页，跨页不遗漏、不重复，旧版请求仍返回数组', async t => {
  const db = openDatabase(':memory:');
  const app = createApp(db);
  t.after(() => app.close());
  const user = db.prepare('INSERT INTO users VALUES (?)');
  const login = db.prepare("INSERT INTO wechat_accounts(user_id,app_id,open_id,coach_id) VALUES (?,'',?,?)");
  for (let i=0; i<103; i++) {
    const id = 'u' + (1000+i);
    user.run(id);
    login.run(id, 'wechat-' + id, i === 102 ? 'li' : null);
  }
  const base = '/api/admin';
  const res = await app.inject({ method: 'POST', url: base + '/session', payload: { password: process.env.WBC_ADMIN_PASSWORD || 'wbc-demo-2026' } });
  const headers = { authorization: 'Bearer ' + res.json().token };
  const read = (q: string) => app.inject({ url: base + '/account-roles?' + q, headers });
  const pages = await Promise.all([1,2,3].map(async page => (await read('role=all&page=' + page)).json<Result>()));
  assert.deepEqual(pages.map(p => [p.rows.length,p.hasNext]), [[50,true],[50,true],[3,false]]);
  assert.equal(pages[0].rows[0].coachId, 'li');
  assert.equal(new Set(pages.flatMap(p => p.rows.map(r => r.id))).size, 103);
  assert.equal((await read('page=1&q=1101')).json<Result>().rows[0].id, 'u1101');
  assert.equal((await read('profile=submitted')).json().length, 50);
  assert.equal((await read('page=0')).statusCode, 400);
});
