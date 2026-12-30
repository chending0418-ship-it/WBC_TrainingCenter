// Run with Node 24: node scripts/perf-smoke.mjs > /tmp/wbc-perf.json
// No server URL, database path, account or external service configuration is accepted.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempDisposableSync } from 'node:fs';
import { Agent, request } from 'node:http';
import { cpus, release, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { addDays, dateAt } from '../apps/api/src/time.ts';

const monday = '2027-03-08';
const web = '/wbctraining/admin/api';
const password = 'perf-demo-only';
const plan = '热身与传接球 15 分钟，分组练习夹杀、垒间传球和高飞球沟通 30 分钟，场地配合及模拟比赛 45 分钟。';
const rounds = 80;
const pool = new Agent({ keepAlive: true, maxSockets: 25 });

function seed(db) {
  const submitted = dateAt('2027-01-02');
  const user = db.prepare('INSERT INTO users(id) VALUES(?)');
  const player = db.prepare('INSERT INTO players(id,legacy_parent_id) VALUES(?,?)');
  const child = db.prepare("INSERT INTO children(player_id,name,birth_month,gender,jersey_number) VALUES(?,?,'2016-08','MALE',?)");
  const registration = db.prepare('INSERT INTO registrations(player_id,submitted_by,status,submitted_at,reviewed_at,revision) VALUES(?,?,?,?,?,?)');
  const link = db.prepare("INSERT INTO parent_players(parent_id,player_id,kind,status,revision,changed_at) VALUES(?,?,'CREATE',?,?,?)");
  const coach = db.prepare('INSERT INTO coaches(id,name,points_per_slot) VALUES(?,?,30)');
  const notice = db.prepare('INSERT INTO announcements(title,body,published_at) VALUES(?,?,?)');
  const lesson = db.prepare(`INSERT INTO class_sessions(id,coach_id,title,venue,starts_at,ends_at,points,capacity,class_kind,training_plan)
    VALUES(?,?,?,?,?,?,90,16,'LARGE',?)`);
  const booking = db.prepare(`INSERT INTO bookings(id,player_id,type,class_id,coach_id,title,venue,starts_at,ends_at,points,
    request_key,request_payload,created_at,approval_pending,booked_by,hour_source,hour_year,hour_settled)
    VALUES(?,?,'GROUP',?,?,?,?,?,?,90,?,'{}',?,?,?,'LARGE',2027,?)`);
  const entry = db.prepare(`INSERT INTO hour_entries(player_id,source,year,kind,delta,minutes,reason,created_at,booking_id)
    VALUES(?,'LARGE',2027,?,?,?,'演示课时',?,?)`);
  db.exec('BEGIN');
  for (let i = 0; i < 300; i++) {
    const id = 'player' + i, status = i < 280 ? 'APPROVED' : 'PENDING';
    user.run(id);
    player.run(id, id);
    child.run(id, '测试队员' + String(i).padStart(3, '0'), String(i % 100));
    registration.run(id, id, status, submitted, i < 280 ? submitted : null, id);
    link.run(id, id, status, id, submitted);
    if (i < 280) entry.run(id, 'CREDIT', 6000, 6000, submitted, null);
  }
  for (let i = 0; i < 4; i++) coach.run('perf' + i, '测试教练' + i);
  for (let i = 0; i < 30; i++) notice.run('演示公告' + i, plan, dateAt(addDays(monday, i - 30)));
  // Seven historical weeks and the measured week. The demo parent trains once per week.
  for (let day = -49; day < 7; day++) {
    const date = addDays(monday, day), bookedAt = dateAt(addDays(date, -7));
    for (let slot = 0; slot < 6; slot++) {
      const index = (49 + day) * 6 + slot;
      const fields = ['lesson' + index, 'perf' + slot % 4, '内外野配合训练', '训练场地 A',
        dateAt(date, 540 + slot * 90), dateAt(date, 630 + slot * 90)];
      lesson.run(...fields, plan);
      for (let j = 0; j < 10; j++) {
        const key = 'booking' + (index * 10 + j);
        const id = day % 7 === 0 && slot === 0 && j === 0 ? 'parent' : 'player' + ((index * 10 + j) % 280);
        const pending = day >= 0 && j === 9 ? 1 : 0;
        booking.run(key, id, ...fields, key, bookedAt, pending, id, Number(day < 0));
        entry.run(id, 'HOLD', 0, 90, bookedAt, key);
        if (day < 0) entry.run(id, 'USE', -90, 90, fields[5], key);
      }
    }
  }
  db.exec('COMMIT');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  const tables = ['children', 'coaches', 'class_sessions', 'bookings', 'hour_entries', 'announcements'];
  const counts = Object.fromEntries(tables.map(table => [table, db.prepare('SELECT count(*) AS n FROM ' + table).get().n]));
  return { ...counts, weekClasses: 56, weekBookings: 420, pendingBookings: 42, pendingPlayers: 20 };
}

async function serve() {
  const { openDatabase } = await import('../apps/api/src/database.ts');
  const { createApp } = await import('../apps/api/src/app.ts');
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'wbc-api-perf-'));
  try {
    const db = openDatabase(join(scratch.path, 'demo.db'));
    const app = createApp(db, () => new Date(dateAt(monday, 390)), { demo: true, webAdminPassword: password });
    try {
      const fixture = seed(db);
      await app.listen({ host: '127.0.0.1', port: 0 });
      process.send({ port: app.server.address().port, fixture,
        sqlite: db.prepare('SELECT sqlite_version() AS version').get().version,
        journal: db.prepare('PRAGMA journal_mode').get().journal_mode,
        schema: db.prepare('PRAGMA user_version').get().user_version });
      await once(process, 'disconnect');
    } finally { await app.close(); }
  } finally { scratch.remove(); }
}

function routes() {
  const cases = [];
  const route = (name, role, path, valid, body) => cases.push({ name, role, path, valid, body });
  const admin = (name, path, valid, body) => route(name, 'admin', web + path, valid, body);
  const parent = (name, path, valid, body) => route(name, 'parent', '/api' + path, valid, body);
  const schedule = '/exports/schedule?from=' + monday + '&to=' + addDays(monday, 6) + '&format=';
  admin('context', '/context', r => r.coaches.length === 6);
  admin('dashboard', '/overview', r => r.todayClasses === 8);
  admin('queue', '/overview?queue=1', r => r.applications.total === 20 && r.bookings.total === 42);
  admin('weekSchedule', '/schedule?view=week&date=' + monday, r => r.length === 56);
  admin('classes', '/classes?date=' + monday, r => r.length === 8);
  admin('coaches', '/coaches', r => r.length === 6);
  admin('pendingBookings', '/bookings?pending=1', r => r.length === 42);
  admin('weekBookings', '/bookings?view=week&date=' + monday, r => r.length === 420);
  admin('registrations', '/registrations?page=1&view=pending', r => r.rows.length === 20);
  admin('players', '/parents?page=1&profile=submitted&sort=jersey-asc', r => r.rows.length === 50 && r.hasNext);
  admin('search', '/parents?page=1&q=' + encodeURIComponent('测试队员01'), r => r.rows.length === 10);
  admin('player', '/parents/player0', r => r.id === 'player0');
  admin('hours', '/accounts/player0?year=2027', r => r.entries.length > 1);
  admin('announcements', '/announcements', r => r.rows.length === 20);
  admin('preview', schedule + 'preview', r => r.rows.length === 20 && r.hasNext);
  admin('csv', schedule + 'csv', r => r.toString().trim().split('\n').length === 57);
  route('publicSchedule', 'public', '/api/public/schedule', r => r.courses.length === 56);
  parent('familySchedule', '/schedule?week=' + monday + '&fallback=public',
    r => r.access === 'MEMBER' && r.courses.length === 56 && r.courses.some(c => c.trainingPlan === plan));
  parent('quote', '/bookings/quote', r => !!r.title, () => ({ type: 'GROUP', classSessionId: '2027-03-12-stability' }));
  parent('familyPlayers', '/me/players', r => r.players.length === 1);
  parent('familyHours', '/me/account?year=2027', r => r.entries.length > 1);
  parent('familyBookings', '/me/bookings?view=family', r => r.upcoming.rows.length === 1 && r.history.rows.length === 7);
  parent('familyAnnouncements', '/me/announcements', r => r.rows.length === 20);
  route('coachWeek', 'coach', '/api/coach/me/schedule?period=week', r => r.lessons.length === 14);
  // Unique dates and slots outside the measured week avoid replaying cached writes.
  let nextSlot = 0;
  admin('createClass', '/classes', r => r.count === 1 && !!r.created[0].id, () => {
    const i = nextSlot++;
    return { requestKey: 'perf-' + i, title: '演示训练', coachId: 'perf0', venue: '训练场地 B', trainingPlan: plan,
      classKind: 'LARGE', date: addDays(monday, 7 + Math.floor(i / 12)), startMinute: 480 + 60 * (i % 12), duration: 60, capacity: 14 };
  });
  admin('pdf', schedule + 'pdf', r => r.subarray(0, 5).toString() === '%PDF-');
  return cases;
}

function send(port, { path, body, role }, tokens) {
  const headers = tokens[role] ? { authorization: 'Bearer ' + tokens[role] } : {};
  if (body) headers['content-type'] = 'application/json';
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, agent: pool, method: body ? 'POST' : 'GET', path, headers,
      signal: AbortSignal.timeout(15000) }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, data: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end(body && JSON.stringify(body()));
  });
}

const round = n => Math.round(n * 100) / 100;

// Reset the seed for each batch. Fixed endpoint order would synchronize slow
// queries with the same position in the queue when 25 clients run 25 cases.
function workload(cases, repeats) {
  let state = 20270308;
  const jobs = [];
  for (let i = 0; i < repeats; i++) {
    const group = [...cases];
    while (group.length) {
      state = state * 16807 % 2147483647;
      jobs.push(group.splice(state % group.length, 1)[0]);
    }
  }
  return jobs;
}

function stats(samples) {
  const times = samples.map(s => s.ms).sort((a,b) => a-b);
  const count = times.length, errors = samples.filter(s => s.error).length;
  const bytes = samples.reduce((n, s) => n + s.bytes, 0);
  const percentile = q => round(times[Math.ceil(count * q) - 1]);
  return { count, errors, errorPct: round(100 * errors / count), p50Ms: percentile(.5), p95Ms: percentile(.95),
    maxMs: percentile(1), bytes, meanBytes: round(bytes / count) };
}

async function run({ port, fixture, sqlite, journal, schema }) {
  const tokens = {};
  for (const [role, path, credentials] of [
    ['admin', web + '/session', { password }], ['parent', '/api/dev/session', { profile: 'parent' }],
    ['coach', '/api/dev/coach-session', { profile: 'coach-perf0' }]
  ]) {
    const response = await send(port, { path, body: () => credentials }, tokens);
    assert.equal(response.status, 200, role);
    tokens[role] = JSON.parse(response.data).token;
    assert.ok(tokens[role]);
  }

  async function time(route) {
    const start = performance.now();
    let bytes = 0, ms;
    try {
      const { status, data } = await send(port, route, tokens);
      ms = performance.now() - start;
      bytes = data.length;
      if (status !== 200) throw Error('HTTP ' + status + ' ' + JSON.parse(data).code);
      const value = ['pdf','csv'].includes(route.name) ? data : JSON.parse(data);
      if (!route.valid(value)) throw Error('Unexpected response');
      return { ms, bytes, name: route.name };
    } catch (error) {
      return { ms: ms ?? performance.now() - start, bytes, name: route.name, error: error.message };
    }
  }
  async function batch(cases, concurrency, repeats) {
    const jobs = workload(cases, repeats);
    const samples = [];
    let cursor = 0;
    const start = performance.now();
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (cursor < jobs.length) samples.push(await time(jobs[cursor++]));
    }));
    const elapsed = performance.now() - start;
    const failures = samples.filter(s => s.error);
    if (failures.length) process.exitCode = 1;
    return { concurrency, elapsedMs: round(elapsed), rps: round(1000 * samples.length / elapsed), ...stats(samples),
      failures: failures.slice(0, 10),
      routes: Object.fromEntries(cases.map(r => [r.name, stats(samples.filter(s => s.name === r.name))])) };
  }
  const cases = routes();
  for (const route of cases) {
    const warmed = await time(route);
    assert.ok(!warmed.error, route.name + ': ' + warmed.error);
  }
  const pdf = cases.pop();
  const mixed = [];
  for (const n of [1, 10, 25]) {
    // Record connection establishment separately from the steady HTTP workload.
    const connections = await batch([cases[0]], n, n);
    mixed.push({ ...await batch(cases, n, rounds), connections });
  }
  const written = new Set();
  for (let i = 0; i <= Math.floor(mixed.length * rounds / 12); i++) {
    const response = await send(port, { path: web + '/classes?date=' + addDays(monday, 7 + i), role: 'admin' }, tokens);
    assert.equal(response.status, 200);
    for (const course of JSON.parse(response.data)) if (course.title === '演示训练') written.add(course.id);
  }
  const expected = 1 + mixed.length * rounds;
  if (written.size !== expected) process.exitCode = 1;
  return { node: process.version, platform: process.platform, arch: process.arch, os: release(),
    cpu: cpus()[0].model, logicalCPUs: cpus().length, ramGiB: round(totalmem() / 2**30),
    sqlite, journal, schema, monday, fixture, rounds, warmupPerCase: 1, writesWithWarmup: { expected, observed: written.size },
    requests: Object.fromEntries([...cases, pdf].map(r => [r.name, (r.body ? 'POST ' : 'GET ') + r.path])),
    mixed, pdf: await batch([pdf], 1, 10) };
}

if (process.send && process.argv[2] === '--serve') {
  await serve();
} else {
  const server = fork(new URL(import.meta.url), ['--serve'], { env: { NODE_ENV: 'test', TMPDIR: tmpdir() }, execArgv: [] });
  const exited = once(server, 'exit');
  try {
    const [meta] = await Promise.race([once(server, 'message'), exited.then(() => { throw Error('Demo server stopped'); })]);
    console.log(JSON.stringify(await run(meta), null, 2));
  } finally {
    pool.destroy();
    if (server.connected) server.disconnect();
    const [code] = await exited;
    assert.equal(code, 0, 'Demo server failed');
  }
}
