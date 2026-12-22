import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { ConversionPreview } from '../../../packages/shared/contracts.js';
import { businessExport } from '../src/business-export.ts';
import { createApp } from '../src/app.ts';
import { openDatabase } from '../src/database.ts';
import { dateAt } from '../src/time.ts';

async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'wbc-conversion-'));
  const file = join(dir, 'test.sqlite'),
    db = openDatabase(file);
  const date = '2027-12-31',
    now = new Date(dateAt(date, 17 * 60));
  const app = createApp(db, () => now);
  t.after(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const client = async (root: string) => {
    const login = await app.inject({ method: 'POST', url: root + '/session', payload: { password: 'wbc-demo-2026' } });
    const headers = { authorization: 'Bearer ' + login.json().token };
    return async (
      path: string,
      payload?: object,
      status = 200,
      method: 'GET' | 'POST' | 'DELETE' = payload ? 'POST' : 'GET'
    ) => {
      const res = await app.inject({ method, url: root + path, headers, payload });
      assert.equal(res.statusCode, status, res.body);
      return res.body ? res.json() : null;
    };
  };
  const web = await client('/wbctraining/admin/api'),
    mini = await client('/api/admin');
  const plan = {
    title: '转课验收',
    date,
    coachId: 'li',
    classKind: 'SMALL',
    startMinute: 1080,
    duration: 120,
    chargeMinutes: 120,
    capacity: 8,
    venue: '训练场地',
    requestKey: 'add'
  };
  await web('/classes', plan);
  const id = (await mini('/classes?date=' + date)).find((c: { title: string }) => c.title === plan.title).id;
  const path = '/class-sessions/' + id + '/conversion';
  const preview = async (): Promise<ConversionPreview> => web(path);
  let seq = 0;
  const ledger = (
    source: string,
    minutes: number,
    player = 'parent',
    status = 200,
    kind = minutes < 0 ? 'ADJUST' : 'CREDIT'
  ) =>
    web(
      '/accounts/' + player + '/ledger',
      { source, kind, minutes, year: 2027, requestKey: 'ledger' + seq++, reason: '验收' },
      status
    );
  const book = (userId = 'parent', classSessionId = id, status = 200) =>
    mini('/bookings', { userId, type: 'GROUP', classSessionId, requestKey: 'book' + seq++ }, status);
  const account = (user = 'parent') => mini('/accounts/' + user + '?year=2027');
  const data = (p: ConversionPreview, choices = 'T') => ({
    reason: '人数不足',
    revision: p.revision,
    choices,
    requestKey: 'tx' + seq++
  });
  const advance = (minute: number) => now.setTime(Date.parse(dateAt(date, minute)));
  const snap = () =>
    ['bookings', 'class_sessions', 'hour_entries', 'class_conversions', 'conversion_seats', 'annual_passes'].map(
      (table) => db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all()
    );
  const audit = () => {
    const result = JSON.parse(
      execFileSync('python3', ['deploy/baseballmaster-shanghai/check-hours.py', file], { encoding: 'utf8' })
    );
    assert.equal(Object.keys(result).length, 7);
    for (const n of Object.values(result)) assert.equal(n, 0);
  };
  return { web, mini, app, db, book, account, preview, data, ledger, advance, snap, audit, path, id, date, file };
}

test('两端只读预览，逐人确认欠课，充值按课型自动抵扣，普通预约和手动扣减不能透支', async (t) => {
  const { web, mini, app, db, book, account, preview, data, ledger, advance, snap, audit, path, date } = await setup(t);
  const booking = await book();
  await ledger('LARGE', -1170);
  const before = snap(),
    p = await preview();
  assert.equal(p.seats[0].shortage, 90);
  assert.deepEqual(await mini(path), p);
  const parent = (await app.inject({ method: 'POST', url: '/api/dev/session', payload: { profile: 'parent' } })).json();
  for (const root of ['/api/admin', '/wbctraining/admin/api']) {
    for (const method of ['GET', 'POST'] as const) {
      const response = await app.inject({
        method,
        url: root + path,
        headers: { authorization: 'Bearer ' + parent.token },
        payload: method === 'GET' ? undefined : { ...data(p, 'D'), confirmDebt: true }
      });
      assert.equal(response.statusCode, 401);
    }
  }
  for (const action of ['', 'T', 'DD', '?'])
    assert.equal((await web(path, data(p, action), 400)).code, 'CHOICE_REQUIRED');
  const body = data(p, 'D');
  for (const confirmDebt of [undefined, false, 'true', 1])
    assert.equal((await web(path, { ...body, confirmDebt }, 400)).code, 'DEBT_CONFIRMATION_REQUIRED');
  assert.equal((await web(path, data(p, 'K'), 400)).code, 'CONSENT_REQUIRED');
  assert.deepEqual(snap(), before);
  const submit = { ...body, confirmDebt: true };
  const first = await web(path, submit);
  assert.deepEqual(await web(path, submit), first);
  assert.equal((await mini(path, submit, 409)).code, 'REQUEST_KEY_REUSED');
  assert.equal((await mini(path, data(p, 'T'), 409)).code, 'CONVERSION_CHANGED');
  const converted = await mini(path);
  assert.equal(converted.from, 'LARGE');
  assert.equal(converted.seats[0].bookingId, booking.id);
  assert.equal(converted.last.debts, 1);
  assert.equal((await account()).small.available, 1200);
  assert.equal((await account()).large.available, -90);
  assert.equal((await ledger('LARGE', -1, 'parent', 409)).code, 'INSUFFICIENT_HOURS');
  await ledger('SMALL', 300);
  assert.equal((await account()).large.available, -90);
  await ledger('LARGE', 30);
  assert.equal((await account()).large.available, -60);
  advance(1200);
  const settled = await account();
  assert.equal(settled.large.held, 0);
  assert.equal(settled.large.available, -60);
  assert.equal(settled.large.breakdown.charged, 120);
  assert.equal((await book('parent', '2028-01-01-stability', 409)).code, 'INSUFFICIENT_HOURS');
  await ledger('LARGE', 120);
  assert.equal((await account()).large.available, 60);
  await book('parent', '2028-01-01-stability');
  assert.equal((await account()).large.available, 0);
  assert.equal(
    db.prepare("SELECT count(*) n FROM hour_entries WHERE booking_id=? AND kind='USE'").get(booking.id)?.n,
    1
  );
  assert.equal(db.prepare('SELECT debt FROM conversion_seats').get()?.debt, 90);
  assert.ok(
    db
      .prepare(
        "SELECT o.session_ref AS session FROM business_changes c JOIN change_origins o ON c.id=o.change_id WHERE c.table_name='class_conversions'"
      )
      .get()?.session
  );
  assert.equal(
    (await web('/classes?date=' + date)).find((c: { title: string }) => c.title === '转课验收').bookedCount,
    1
  );
  audit();
});

test('一人免扣、一人经家长同意保留原计费，开课后转回再转出，课后免扣可冲正', async (t) => {
  const { web, mini, book, account, preview, data, ledger, advance, audit, path, date } = await setup(t);
  for (const player of ['parent', 'other-parent']) {
    await book(player);
    await ledger('LARGE', -1200, player);
  }
  advance(1080);
  const p = await preview();
  assert.equal(p.phase, 'DURING');
  const actions = p.seats.map((s) => (s.name === '陈同学' ? 'W' : 'K')).join('');
  await mini(path, { ...data(p, actions), confirmKeep: true });
  const latest = await preview();
  assert.equal(latest.last?.kept, 1);
  assert.equal(latest.last?.waived, 1);
  assert.equal((await account()).small.held, 0);
  assert.equal((await account('other-parent')).small.held, 120);
  const bookings = await web('/bookings?date=' + date);
  assert.equal(bookings.find((b: { userId: string }) => b.userId === 'parent').points, 0);
  assert.ok(bookings.every((b: { classKind: string }) => b.classKind === 'LARGE'));
  await web(path, data(latest, 'TT'));
  assert.equal((await account('other-parent')).small.held, 120);
  await web(path, { ...data(await preview(), actions), confirmKeep: true });
  advance(1201);
  assert.equal((await account()).large.used, 1200); // seed adjustment only
  assert.equal((await account()).large.breakdown.charged, 0);
  assert.equal((await account()).small.used, 0);
  assert.equal((await account('other-parent')).small.used, 120);
  await web(path, data(await preview(), 'TT'));
  assert.equal((await account()).small.used, 120);
  await web(path, data(await preview(), 'WW'));
  for (const player of ['parent', 'other-parent']) {
    assert.equal((await account(player)).small.used, 0);
    assert.equal((await account(player)).large.breakdown.charged, 0);
  }
  audit();
});

test('下课后年卡和课时包反复转换，原扣款逐笔冲正且不重复结算，保留历史和预约编号', async (t) => {
  const { web, mini, book, account, preview, data, ledger, advance, db, audit, path } = await setup(t);
  const b = await book();
  await ledger('PASS', 0, 'parent', 200, 'OPEN');
  advance(1200);
  const p = await preview();
  assert.equal(p.phase, 'AFTER');
  assert.equal(p.seats[0].target, 'PASS');
  const original = db.prepare("SELECT * FROM hour_entries WHERE kind='USE'").get()!;
  for (let i = 0; i < 2; i++) {
    await web(path, data(await preview()));
    const pass = await account();
    assert.equal(pass.small.used, 0);
    assert.equal(pass.small.breakdown.charged, 0);
    assert.equal(pass.small.remaining, 1200);
    assert.equal(pass.passUsed, 120);
    assert.equal((await preview()).seats[0].bookingId, b.id);
    await mini(path, data(await preview()));
    const small = await account();
    assert.equal(small.passUsed, 0);
    assert.equal(small.small.remaining, 1080);
    assert.equal(small.small.breakdown.charged, 120);
    assert.equal(small.small.breakdown.added, 0);
    audit();
  }
  const report = businessExport(db, 'deductions', 'csv');
  assert.equal(report.body.toString().trim().split('\n').length, 2);
  assert.ok(report.body.toString().includes('精品小团课'));
  assert.deepEqual(db.prepare('SELECT * FROM hour_entries WHERE id=?').get(original.id), original);
  assert.equal(
    db.prepare("SELECT count(*) n FROM hour_entries WHERE kind='REVERSE' AND original=?").get(original.id)?.n,
    1
  );
  assert.throws(() => db.exec('DELETE FROM class_conversions'), /Append-only/);
  assert.throws(() => db.exec("UPDATE conversion_seats SET decision='KEEP'"), /Append-only/);
});

test('预览后名单、余额、开课或下课状态变化均拦截，第二人写入失败回滚整班', async (t) => {
  const { web, book, preview, data, ledger, advance, snap, db, audit, path } = await setup(t);
  await book();
  for (const change of [
    () => book('other-parent'),
    () => ledger('LARGE', 60),
    () => advance(1081),
    () => advance(1201)
  ]) {
    const before = await preview();
    await change();
    assert.equal((await web(path, data(before, 'T'.repeat(before.seats.length)), 409)).code, 'CONVERSION_CHANGED');
  }
  const p = await preview(),
    before = snap();
  db.exec(`CREATE TRIGGER fail_second BEFORE INSERT ON conversion_seats WHEN (SELECT count(*) FROM conversion_seats)=1
    BEGIN SELECT RAISE(ABORT,'forced second failure'); END`);
  const body = data(p, 'TT');
  const log = t.mock.method(console, 'error', () => {});
  await web(path, body, 500);
  log.mock.restore();
  assert.deepEqual(snap(), before);
  db.exec('DROP TRIGGER fail_second');
  await web(path, body);
  audit();
});

test('待确认名额保留状态，转换后取消与超时只释放当前占用，未确认不扣课', async (t) => {
  const { web, app, book, preview, data, ledger, account, advance, audit, id, path } = await setup(t);
  const parent = (await app.inject({ method: 'POST', url: '/api/dev/session', payload: { profile: 'parent' } })).json();
  const pending = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    headers: { authorization: 'Bearer ' + parent.token },
    payload: { type: 'GROUP', classSessionId: id, requestKey: 'pending' }
  });
  assert.equal(pending.json().status, 'PENDING');
  const other = await book('other-parent');
  for (const user of ['parent', 'other-parent']) await ledger('LARGE', -1200, user);
  await web(path, { ...data(await preview(), 'DD'), confirmDebt: true });
  assert.equal((await preview()).seats.find((s) => s.bookingId === pending.json().id)?.state, 'PENDING');
  await web('/bookings/' + other.id, {}, 204, 'DELETE');
  assert.equal((await account('other-parent')).large.available, 0);
  advance(1080);
  assert.equal((await preview()).seats.length, 0);
  assert.equal((await account()).large.available, 0);
  audit();
});

test('已结算后欠课只记实际差额，重复转换可冲回，撤销充值不能重新制造未经确认的欠课', async (t) => {
  const { ledger, advance, book, web, preview, data, path, account, audit, db, app } = await setup(t);
  await book();
  await ledger('LARGE', -1160);
  advance(1210);
  const p = await preview();
  assert.equal(p.seats[0].shortage, 80);
  const body = { ...data(p, 'D'), confirmDebt: true };
  const responses = await Promise.all([web(path, body), web(path, body)]);
  assert.deepEqual(responses[0], responses[1]);
  assert.equal((await account()).large.remaining, -80);
  assert.equal((await account()).small.breakdown.charged, 0);
  assert.equal((await preview()).seats[0].previousDebt, 80);
  audit();
  const topUp = await ledger('LARGE', 90);
  assert.equal((await account()).large.available, 10);
  const undo = { kind: 'REVERSE', original: topUp.id, reason: '验证透支保护', requestKey: 'reversal' };
  assert.equal((await web('/accounts/parent/ledger', undo, 409)).code, 'INSUFFICIENT_HOURS');
  const parent = (await app.inject({ method: 'POST', url: '/api/dev/session', payload: { profile: 'parent' } })).json();
  const headers = { authorization: 'Bearer ' + parent.token };
  const reservations = (await app.inject({ url: '/api/me/bookings', headers })).json();
  assert.equal(reservations[0].classKind, 'LARGE');
  assert.equal(reservations[0].source, 'LARGE');
  assert.equal(reservations[0].points, 120);
  assert.ok(!JSON.stringify(reservations).includes('人数不足'));
  await web(path, data(await preview()));
  assert.equal((await account()).large.remaining, 130);
  assert.equal((await account()).small.breakdown.charged, 120);
  assert.equal(db.prepare("SELECT count(*) n FROM bookings WHERE status='CONFIRMED'").get()?.n, 1);
  audit();
});

test('转课后普通预约按新课型收费，原报价失效，拒绝过期或已停开的班次', async (t) => {
  const { web, mini, app, book, preview, data, id, path, account, date } = await setup(t);
  const parent = (
    await app.inject({ method: 'POST', url: '/api/dev/session', payload: { profile: 'other-parent' } })
  ).json();
  const headers = { authorization: 'Bearer ' + parent.token };
  const payload = { type: 'GROUP', classSessionId: id };
  const quote = (await app.inject({ method: 'POST', url: '/api/bookings/quote', headers, payload })).json();
  await book();
  await web(path, data(await preview()));
  const changed = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    headers,
    payload: { ...payload, requestKey: 'old', expectedRevision: quote.revision }
  });
  assert.equal(changed.json().code, 'QUOTE_CHANGED');
  assert.equal((await book('other-parent')).source, 'LARGE');
  const lesson = (await mini('/classes?date=' + date)).find((c: { id: string }) => c.id === id);
  const close = await app.inject({ method: 'POST', url: '/api/admin/session', payload: { password: 'wbc-demo-2026' } });
  const response = await app.inject({
    method: 'PUT',
    url: '/api/admin/class-sessions/' + id,
    headers: { authorization: 'Bearer ' + close.json().token },
    payload: { ...lesson, status: 'CLOSED', expectedBookedCount: 2 }
  });
  assert.equal(response.statusCode, 204);
  assert.equal((await web(path, undefined, 409)).code, 'CLASS_UNAVAILABLE');
  assert.equal((await account()).large.held, 0);
  assert.equal((await account()).small.held, 0);
});
