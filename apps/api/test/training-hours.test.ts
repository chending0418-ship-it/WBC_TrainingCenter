import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createApp } from '../src/app.ts';
import { openDatabase } from '../src/database.ts';
import { dateAt } from '../src/time.ts';

async function fixture(t: TestContext, start = dateAt('2027-12-30', 480)) {
  let now = new Date(start);
  const db = openDatabase(':memory:');
  const app = createApp(db, () => now);
  t.after(() => app.close());
  const parent = (
    await app.inject({ method: 'POST', url: '/api/dev/session', payload: { profile: 'parent' } })
  ).json().token;
  const root = '/wbctraining/admin/api';
  const staff = (
    await app.inject({ method: 'POST', url: root + '/session', payload: { password: 'wbc-demo-2026' } })
  ).json().token;
  const write = (payload: object, requestKey: string) =>
    app.inject({
      method: 'POST',
      url: root + '/accounts/parent/ledger',
      headers: { authorization: 'Bearer ' + staff },
      payload: { ...payload, reason: '测试录入', requestKey }
    });
  const quote = (id: string) =>
    app.inject({
      method: 'POST',
      url: '/api/bookings/quote',
      headers: { authorization: 'Bearer ' + parent },
      payload: { type: 'GROUP', classSessionId: id }
    });
  const book = (id: string, key: string) =>
    app.inject({
      method: 'POST',
      url: root + '/bookings',
      headers: { authorization: 'Bearer ' + staff },
      payload: { type: 'GROUP', classSessionId: id, userId: 'parent', requestKey: key }
    });
  const account = async (year: number) =>
    (
      await app.inject({ url: '/api/me/account?year=' + year, headers: { authorization: 'Bearer ' + parent } })
    ).json();
  return {
    db,
    app,
    write,
    quote,
    book,
    account,
    staffAccount: async (year: number) => (await app.inject({
      url: root + '/accounts/parent?year=' + year, headers: { authorization: 'Bearer ' + staff }
    })).json(),
    setClock: (day: string, minute: number) => {
      now = new Date(dateAt(day, minute));
    }
  };
}

test('家长和管理端的姓名勾章仅表示当前有效年卡，与查询年份无关', async t => {
  const { account, staffAccount, write } = await fixture(t);
  for (const year of [2026, 2028]) {
    assert.equal((await write({ kind:'OPEN', source:'PASS', year }, 'pass-' + year)).statusCode, 200);
  }
  for (const read of [account, staffAccount]) {
    for (const year of [2026, 2027, 2028]) {
      const row = await read(year);
      assert.equal(row.annual, year !== 2027);
      assert.equal(row.currentAnnual, 0);
    }
  }
  const opened = await write({ kind:'OPEN', source:'PASS', year:2027 }, 'pass-now');
  assert.equal(opened.statusCode, 200);
  for (const read of [account, staffAccount]) {
    assert.equal((await read(2027)).currentAnnual, 1);
    const other = await read(2029);
    assert.equal(other.annual, false);
    assert.equal(other.currentAnnual, 1);
  }
  assert.equal((await write({ kind:'REVERSE', original:opened.json().id }, 'undo-pass-now')).statusCode, 200);
  for (const read of [account, staffAccount]) assert.equal((await read(2028)).currentAnnual, 0);
});

test('未来自然年可提前开通，年卡和另购大团课共存，小班课独立', async (t) => {
  const { db, write, quote, book, account } = await fixture(t);
  const annual = { kind: 'OPEN', source: 'PASS', year: 2028 };
  const first = await write(annual, 'future');
  assert.equal(first.statusCode, 200);
  assert.equal((await write(annual, 'future')).json().id, first.json().id);
  assert.equal((await write(annual, 'another')).json().code, 'PASS_EXISTS');
  assert.equal(
    (await write({ source: 'LARGE', kind: 'CREDIT', year: 2028, minutes: 1200 }, 'large')).statusCode,
    200
  );
  assert.equal((await quote('2027-12-31-stability')).json().source, 'LARGE');
  assert.equal((await quote('2028-01-01-stability')).json().source, 'PASS');
  assert.equal((await quote('2028-01-01-strength')).json().source, 'SMALL');
  assert.equal((await account(2027)).annual, false);
  assert.equal((await book('2028-01-01-stability', 'large-book')).statusCode, 200);
  assert.equal((await book('2028-01-01-strength', 'small-book')).statusCode, 200);
  assert.deepEqual((await account(2028)).large, { available: 2400, remaining: 2400, held: 0, used: 0,
    breakdown: { purchased: 2400, added: 0, charged: 0, deducted: 0 } });
  assert.equal((await account(2027)).small.available, 1140);
  assert.equal((await write({ kind: 'REVERSE', original: first.json().id }, 'in-use')).json().code, 'PASS_IN_USE');
  assert.equal(db.prepare("SELECT count(*) AS n FROM annual_passes WHERE player_id='parent'").get()?.n, 1);
});

test('另购两种课时均可跨年结算，年卡使用计入开课年度', async (t) => {
  const { db, write, book, account, setClock } = await fixture(t);
  assert.equal((await book('2028-01-02-stability', 'across-years')).json().source, 'LARGE');
  assert.equal((await write({ kind: 'OPEN', source: 'PASS', year: 2028 }, 'pass')).statusCode, 200);
  assert.equal((await book('2028-01-01-stability', 'pass-book')).statusCode, 200);
  assert.equal((await book('2028-01-01-strength', 'small-book')).statusCode, 200);
  setClock('2028-01-01', 1200);
  // Trigger settlement after the previous login expires, then read with a fresh parent session.
  const { settleDue, hoursSummary } = await import('../src/training-hours.ts');
  const end = dateAt('2028-01-01', 1200);
  settleDue(db, end);
  settleDue(db, end);
  const summary = hoursSummary(db, 'parent', 2028, end);
  assert.equal(summary.passUsed, 60);
  assert.deepEqual(summary.small, { available: 1140, held: 0, remaining: 1140, used: 60 });
  assert.equal(hoursSummary(db, 'parent', 2027, end).passUsed, 0);
  assert.equal((await account(2028)).code, 'NOT_AUTHORIZED');
});

test('课时明细区分年卡、课时包、实际扣课和手动增减，撤销后按原项目冲回', async t => {
  const { db, write, account, book, setClock } = await fixture(t);
  const post = async (body: object, key: string) => {
    const res = await write(body, key);
    assert.equal(res.statusCode, 200, res.body);
    return res.json().id;
  };
  for (const row of db.prepare("SELECT id FROM hour_entries WHERE player_id='parent' AND kind='CREDIT'").all()) {
    await post({ kind: 'REVERSE', original: row.id }, 'undo-seed-' + row.id);
  }
  await post({ kind: 'OPEN', source: 'PASS', year: 2027 }, 'pass');
  await post({ kind: 'ADJUST', source: 'LARGE', minutes: 120 }, 'extra');
  await post({ kind: 'CREDIT', source: 'SMALL', minutes: 3000 }, 'purchase');
  for (const [lesson, points, start] of [['strength',120,510], ['stability',300,630]] as const) {
    const id = '2027-12-30-' + lesson;
    db.prepare('UPDATE class_sessions SET points=?,starts_at=?,ends_at=? WHERE id=?')
      .run(points, dateAt('2027-12-30', start), dateAt('2027-12-30', start + points), id);
    assert.equal((await book(id, lesson)).statusCode, 200);
  }
  setClock('2027-12-30', 935);
  assert.equal((await account(2027)).small.remaining, 2880);
  const debit = await post({ kind:'ADJUST', source:'SMALL', minutes:-120 }, 'debit');
  assert.equal((await account(2027)).small.remaining, 2760);
  const credit = await post({ kind:'ADJUST', source:'SMALL', minutes:240 }, 'credit');
  const summary = await account(2027);
  assert.equal(summary.passUsed, 300);
  assert.deepEqual(summary.large, { available:120, remaining:120, used:0, held:0,
    breakdown:{ purchased:0, added:120, charged:0, deducted:0 } });
  assert.deepEqual(summary.small, { available:3000, remaining:3000, used:240, held:0,
    breakdown:{ purchased:3000, added:240, charged:120, deducted:120 } });
  await post({ kind:'REVERSE', original:credit }, 'undo-credit');
  assert.equal((await account(2028)).small.remaining, 2760);
  await post({ kind:'REVERSE', original:debit }, 'undo-debit');
  assert.deepEqual((await account(2028)).small.breakdown, { purchased:3000, added:0, charged:120, deducted:0 });
});

test('补录与撤销保护已占用课时，拒绝重复撤销，未使用年卡可撤销重开', async (t) => {
  const { write, book, account } = await fixture(t);
  assert.equal((await write({kind:'ADJUST',source:'LARGE',minutes:-1200}, 'empty')).statusCode,200);
  const credit = (await write({ kind: 'CREDIT', source: 'LARGE', minutes: 1200 }, 'credit')).json();
  assert.equal((await book('2028-01-01-stability', 'reserve')).statusCode, 200);
  assert.equal(
    (await write({ kind: 'REVERSE', original: credit.id }, 'reverse-credit')).json().code,
    'INSUFFICIENT_HOURS'
  );
  const adjust = (await write({ kind: 'ADJUST', source: 'LARGE', year: 2028, minutes: -1140 }, 'correct')).json();
  assert.equal((await account(2028)).large.available, 0);
  assert.equal((await write({ kind: 'REVERSE', original: adjust.id }, 'reverse')).statusCode, 200);
  assert.equal((await write({ kind: 'REVERSE', original: adjust.id }, 'duplicate')).json().code, 'NOT_REVERSIBLE');
  assert.equal((await account(2028)).large.available, 1140);
  const annual = { kind: 'OPEN', source: 'PASS', year: 2029 };
  const opened = (await write(annual, 'annual')).json();
  assert.equal((await write({ kind: 'REVERSE', original: opened.id }, 'undo')).statusCode, 200);
  assert.equal((await account(2029)).annual, false);
  assert.equal((await write(annual, 'reopen')).statusCode, 200);
});

test('公开名录返回文字和照片标识，旧私教的公开和管理入口均已注销', async (t) => {
  const { app } = await fixture(t);
  const list = await app.inject({ url: '/api/public/coaches' });
  assert.equal(list.statusCode, 200);
  for (const row of list.json()) assert.deepEqual(Object.keys(row).sort(), ['avatarKey','id', 'introduction', 'name','surname']);
  for (const url of [
    '/api/public/private-coaches',
    '/api/me/private-coaches',
    '/api/admin/coaches/li/hours',
    '/api/coach-avatars/old'
  ])
    assert.equal((await app.inject({ url })).statusCode, 404);
});

test('停开班次核对最新人数，全部释放预约占用并保留历史记录', async (t) => {
  const { app, book, account } = await fixture(t);
  const login = await app.inject({
    url: '/api/admin/session',
    method: 'POST',
    payload: { password: 'wbc-demo-2026' }
  });
  const headers = { authorization: 'Bearer ' + login.json().token };
  const id = '2027-12-31-strength';
  assert.equal((await book(id, 'close-class')).statusCode, 200);
  const list = (await app.inject({ url: '/api/admin/classes?date=2027-12-31', headers })).json<{ id: string }[]>();
  const lesson = list.find((row) => row.id === id)!;
  const close = (expectedBookedCount: number) =>
    app.inject({
      method: 'PUT',
      url: '/api/admin/class-sessions/' + id,
      headers,
      payload: { ...lesson, status: 'CLOSED', expectedBookedCount }
    });
  assert.equal((await close(0)).json().code, 'SCHEDULE_CHANGED');
  assert.equal((await account(2027)).small.held, 60);
  assert.equal((await close(1)).statusCode, 204);
  assert.equal((await close(1)).statusCode, 204);
  const latest = await account(2027);
  assert.equal(latest.small.available, 1200);
  assert.equal(latest.entries.filter((e: { kind: string }) => e.kind === 'RELEASE').length, 1);
});

test('两种课时均可自定义充值，跨年后仍可预约，调整和撤销保留分类', async t => {
  const {write,account,staffAccount,quote,setClock}=await fixture(t,dateAt('2027-12-31',1439));
  const before=await account(2027);
  for (const minutes of [0,-30,0.5,600001]) {
    assert.equal((await write({source:'LARGE',kind:'CREDIT',minutes},'invalid-'+minutes)).statusCode,400);
  }
  for (const minutes of [1,90,25*60,20*60]) {
    const credit={source:'LARGE',kind:'CREDIT',minutes};
    const response=await write(credit,'pack-'+minutes);
    assert.equal(response.statusCode,200);
    assert.equal((await write(credit,'pack-'+minutes)).json().id,response.json().id);
  }
  const purchased=1+90+45*60;
  assert.equal((await write({source:'SMALL',kind:'CREDIT',minutes:135},'small')).statusCode,200);
  const manual=await write({source:'LARGE',kind:'ADJUST',minutes:-90},'manual');
  assert.equal(manual.statusCode,200);
  setClock('2028-01-01',1);
  for (const read of [account,staffAccount]) {
    const after=await read(2028);
    assert.equal(after.large.available,before.large.available+purchased-90);
    assert.equal(after.large.breakdown.purchased,before.large.breakdown.purchased+purchased);
    assert.equal(after.large.breakdown.deducted,90);
    assert.equal(after.small.available,before.small.available+135);
  }
  for (const [lesson,kind] of [['stability','large'],['strength','small']]) {
    const result=await quote('2028-01-02-'+lesson);
    assert.equal(result.statusCode,200);
    assert.equal(result.json().availableMinutes,(await account(2028))[kind].available);
  }
  assert.equal((await write({kind:'REVERSE',original:manual.json().id},'reverse')).statusCode,200);
  assert.equal((await account(2028)).large.available,before.large.available+purchased);
});

test('退回后双端旧链接只读，充值、调整、开卡、撤销和背号修改均无写入', async t => {
  const {app,db,write}=await fixture(t);
  const credit=await write({source:'LARGE',kind:'CREDIT',minutes:135},'first');
  db.exec("UPDATE registrations SET status='RETURNED' WHERE player_id='parent'");
  const snapshot=()=>['hour_entries','annual_passes','staff_requests','children'].map(table=>db.prepare('SELECT * FROM '+table).all());
  const before=snapshot();
  for (const root of ['/api/admin','/wbctraining/admin/api']) {
    const login=await app.inject({method:'POST',url:root+'/session',payload:{password:'wbc-demo-2026'}});
    const headers={authorization:'Bearer '+login.json().token};
    const read=async (path:string)=>(await app.inject({headers,url:root+path})).json();
    assert.equal((await read('/accounts/parent')).registrationStatus,'RETURNED');
    assert.equal((await read('/parents/parent')).registrationStatus,'RETURNED');
    assert.deepEqual((await read('/parents?profile=submitted&page=1&q='+encodeURIComponent('陈'))).rows,[]);
    assert.equal((await read('/parents?status=RETURNED&page=1')).rows[0].id,'parent');
    for (const entry of [{kind:'OPEN',source:'PASS',year:2028},{kind:'CREDIT',source:'SMALL',minutes:60},
      {kind:'ADJUST',source:'LARGE',minutes:-15},{kind:'ADJUST',source:'SMALL',minutes:60},
      {kind:'REVERSE',original:credit.json().id}]) {
      const result=await app.inject({method:'POST',url:root+'/accounts/parent/ledger',headers,
        payload:{...entry,requestKey:'blocked',reason:'退回后操作'}});
      assert.equal(result.statusCode,409);
      assert.equal(result.json().code,'PLAYER_RETURNED');
    }
    const jersey=await app.inject({method:'PUT',url:root+'/parents/parent/jersey',headers,payload:{number:'10'}});
    assert.equal(jersey.json().code,'PLAYER_RETURNED');
  }
  assert.deepEqual(snapshot(),before);
});
