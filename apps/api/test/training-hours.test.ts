import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createApp } from '../src/app.ts';
import { openDatabase } from '../src/database.ts';
import { dateAt } from '../src/time.ts';

async function fixture(t: TestContext) {
  let now = new Date(dateAt('2027-12-30', 480));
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
    setClock: (day: string, minute: number) => {
      now = new Date(dateAt(day, minute));
    }
  };
}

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
  assert.deepEqual((await account(2028)).large, { available: 2400, remaining: 2400, held: 0, used: 0 });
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

test('大团队训练四档入账跨年共用，小团课和人工调整继续支持小数小时', async t => {
  const {write,account}=await fixture(t);
  const before=(await account(2027)).large.available;
  for(const hours of [20,30,40,50]) {
    const credit={source:'LARGE',kind:'CREDIT',minutes:hours*60};
    const response=await write(credit,'pack-'+hours);
    assert.equal(response.statusCode,200);
    assert.equal((await write(credit,'pack-'+hours)).json().id,response.json().id);
  }
  assert.equal((await write({source:'LARGE',kind:'CREDIT',minutes:25*60},'invalid')).json().code,'INVALID_PACK');
  assert.equal((await account(2028)).large.available,before+140*60);
  assert.equal((await write({source:'SMALL',kind:'CREDIT',minutes:90},'small')).statusCode,200);
  assert.equal((await write({source:'LARGE',kind:'ADJUST',minutes:-90},'manual')).statusCode,200);
  assert.equal((await account(2028)).large.available,before+140*60-90);
});
