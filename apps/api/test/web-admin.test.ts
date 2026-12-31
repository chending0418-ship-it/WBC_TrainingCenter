import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApp } from '../src/app.ts';
import { openDatabase } from '../src/database.ts';

const base = '/wbctraining/admin';
test('Web 管理端静态资源可访问，生产数据需要独立管理员凭据，退出使会话失效', async context => {
  const app = createApp(openDatabase(':memory:'), undefined, { demo: false, webAdminPassword: 'test-password' });
  context.after(() => app.close());
  for (const path of ['', '/', '/admin.css', '/icons/parents.svg', '/icons/coaches.svg',
    '/training-notice.js', '/manual-notice.js', '/manual-library.js', '/notice-coaches.js', '/notice-storage.js', '/notice-renderer.js', '/club-header.webp',
    '/app.js', '/conversion.js', '/coaches.js', '/admin-booking.js']) {
    assert.equal((await app.inject(base + path)).statusCode, 200);
  }
  const channels = await app.inject(base + '/club-channels.jpg');
  assert.equal(channels.statusCode, 200);
  assert.equal(channels.headers['content-type'], 'image/jpeg');
  assert.match(String(channels.headers['cache-control']), /max-age=86400/);
  assert.equal((await app.inject(base + '/private-hours.js')).statusCode,404);
  assert.equal((await app.inject(base + '/api/overview')).statusCode, 401);
  const login = (password: string) => app.inject({ url: base + '/api/session', method: 'POST', payload: { password } });
  assert.equal((await login('wbc-demo-2026')).statusCode, 401);
  const response = await login('test-password');
  assert.equal(response.statusCode, 200);
  const headers = { authorization: 'Bearer ' + response.json<{ token: string }>().token };
  assert.equal((await app.inject({ url: base + '/api/overview', headers })).statusCode, 200);
  assert.equal((await app.inject({ url: '/api/schedule', headers })).statusCode, 401);
  assert.equal((await app.inject({ method: 'DELETE', url: base + '/api/session', headers })).statusCode, 204);
  assert.equal((await app.inject({ url: base + '/api/overview', headers })).statusCode, 401);
});

test('队员年卡徽章在两种 Web 后台入口都能加载 SVG', async context => {
  const app = createApp(openDatabase(':memory:'));
  context.after(() => app.close());
  const { annualBadge } = await import(new URL('../../web-admin/ui.js', import.meta.url).href);
  assert.equal(annualBadge(false), '');
  const src = /src="([^"]+)"/.exec(annualBadge(true).value)?.[1];
  assert.ok(src);
  for (const entry of [base, base + '/']) {
    const asset: URL = new URL(src, 'https://example.org' + entry + '#people');
    const response = await app.inject(asset.pathname);
    assert.equal(response.statusCode, 200, asset.pathname);
    assert.match(String(response.headers['content-type']), /^image\/svg\+xml/);
    assert.match(response.body, /<svg\b/);
  }
});

test('生产环境未配置 Web 密码时关闭密码登录', async context => {
  const app = createApp(openDatabase(':memory:'), undefined, { demo: false });
  context.after(() => app.close());
  const response = await app.inject({ url: base + '/api/session', method: 'POST', payload: { password: 'wbc-demo-2026' } });
  assert.equal(response.statusCode, 503);
});

test('管理名单在筛选后的全体队员中按数字背号排序，分页稳定，未填号码始终在末尾', async context => {
  const db = openDatabase(':memory:');
  const app = createApp(db, undefined, { demo:false, webAdminPassword:'test-password' });
  context.after(() => app.close());
  const players = Array.from({length:57}, (_,i) => ({
    id: 'player-'+String(i).padStart(2,'0'), name:'测试'+String(i).padStart(2,'0'),
    jerseyNumber: ([null, '', '0', '00', '2', '07', '7', '10', '100', '9999'] as const)[i%10]
  }));
  for (const row of players) {
    db.prepare('INSERT INTO players(id) VALUES (?)').run(row.id);
    db.prepare('INSERT INTO children(player_id,name,jersey_number) VALUES (?,?,?)').run(row.id,row.name,row.jerseyNumber);
  }
  const login = await app.inject({url:base+'/api/session',method:'POST',payload:{password:'test-password'}});
  const headers = {authorization:'Bearer '+login.json().token};
  const get=(q:string)=>app.inject({url:base+'/api/parents?profile=submitted&'+q,headers});
  for (const [sort, sign] of [['jersey-asc',1],['jersey-desc',-1]] as const) {
    const expected = [...players].sort((a,b) =>
      Number(!a.jerseyNumber)-Number(!b.jerseyNumber) || (Number(a.jerseyNumber)-Number(b.jerseyNumber))*sign || a.id.localeCompare(b.id));
    const ids=[];
    for (const page of [1,2]) {
      const response = await get('sort='+sort+'&page='+page);
      assert.equal(response.statusCode,200);
      const result=response.json<{rows:typeof players;hasNext:boolean}>();
      assert.equal(result.hasNext,page===1);
      assert.equal(result.rows.length,page===1?50:7);
      ids.push(...result.rows.map(({id,jerseyNumber})=>[id,jerseyNumber]));
    }
    assert.deepEqual(ids,expected.map(({id,jerseyNumber})=>[id,jerseyNumber]));
    const searched = (await get('sort='+sort+'&page=1&q=07')).json<{rows:{id:string}[]}>();
    assert.deepEqual(searched.rows.map(r=>r.id),expected.filter(r=>r.jerseyNumber==='07'||r.name.includes('07')).map(r=>r.id));
  }
  assert.equal((await get('')).json().length,50);
  assert.equal((await get('sort=invalid&page=1')).statusCode,400);
  assert.equal((await get('page=-1')).statusCode,400);
});
