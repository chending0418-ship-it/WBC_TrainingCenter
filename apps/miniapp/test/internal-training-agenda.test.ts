import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { staffReadAffected } from '../src/lib/staff-read-dependencies.ts';

// Load the real page handlers with the miniapp's extensionless TypeScript imports.
const hooks = registerHooks({
  resolve(specifier, context, next) {
    return next(specifier.startsWith('.') && !specifier.endsWith('.ts') ? specifier + '.ts' : specifier, context);
  }
});
const { signInWechat, selectWechatRole } = await import('../src/lib/session.ts');
async function page(name: string) {
  let instance;
  globalThis.Page = methods => {
    instance = { ...methods, setData(values, ready) { Object.assign(this.data, values); ready?.(); } };
  };
  await import('../src/pages/' + name + '/index.ts');
  return instance;
}
const dashboard = await page('admin');
const schedule = await page('admin-schedule');
const coach = await page('coach');
hooks.deregister();
delete globalThis.Page;

const date = '2031-01-06';
const period = {
  type: 'INTERNAL', id: 'internal-1', noticeId: 'n1', revision: 2, date, title: 'U10 集训', venue: '一号场地',
  coachIds: ['a', 'b'], coachName: '张、徐教练', trainingPlan: '防守', periodCount: 2,
  startsAt: date + 'T01:00:00.000Z', endsAt: date + 'T02:00:00.000Z'
};
const second = { ...period, id: 'internal-2', trainingPlan: '打击', startsAt: date + 'T05:00:00.000Z', endsAt: date + 'T06:00:00.000Z' };
const lesson = {
  id: 'class-1', type: 'GROUP', title: '投球', classKind: 'SMALL', date, venue: '二号场地', coachName: '张',
  bookable: true, bookedCount: 3, attendees: [], startsAt: date + 'T03:00:00.000Z', endsAt: date + 'T04:00:00.000Z'
};
const tap = id => ({ currentTarget: { dataset: { id } } });

async function login(t, role, respond) {
  const modal = { confirm: false, content: '' };
  const calls = [];
  globalThis.wx = {
    login: ({ success }) => success({ code: 'test' }),
    showModal({ content, success }) { modal.content = content; success({ confirm: modal.confirm }); },
    request({ url, method, data, success }) {
      const path = url.slice(url.indexOf('/api/'));
      if (path.startsWith('/api/auth/')) return success({ statusCode: 200, data: { token: 'test', roles: [role], role } });
      calls.push({ path, method, data });
      success({ statusCode: 200, ...respond(path) });
    },
    stopPullDownRefresh() {}, showToast() {}, pageScrollTo() {}
  };
  t.after(() => { delete globalThis.wx; });
  await signInWechat();
  await selectWechatRole(role, undefined, undefined, true);
  return { modal, calls };
}

test('管理员共享周日程，按时段显示内部训练，名额和课型统计不变；整份取消仅提交一次并刷新', async t => {
  const path = '/api/admin/schedule?date=' + date + '&view=week&includeInternal=1';
  const cancel = '/api/admin/internal-trainings/n1/cancel';
  let rows = [period, lesson, second];
  const { modal, calls } = await login(t, 'ADMIN', route => {
    if (route === '/api/admin/context') return { data: { today: date, lastDate: '2031-02-04', coaches: [] } };
    if (route === '/api/admin/overview?queue=1') return { data: { applications: { total: 0 }, bookings: { total: 0 } } };
    if (route === path) return { data: rows };
    if (route === cancel) {
      rows = [lesson];
      return { data: { noticeId: 'n1', revision: 3, scheduled: false } };
    }
    throw Error(route);
  });
  schedule.onLoad({ date, id: second.id });
  await Promise.all([dashboard.refresh(), schedule.load()]);
  assert.equal(dashboard.data.agendaSummary, '1 节课 · 内部训练 2 个时段');
  assert.deepEqual([dashboard.data.groupCount, dashboard.data.privateCount, dashboard.data.occupied], [0, 1, 3]);
  assert.equal(schedule.data.dates[0].summary, dashboard.data.agendaSummary);
  assert.equal(schedule.data.expandedId, second.id);
  assert.equal(schedule.data.groups[0].lessons[2].coachLabel, '张教练、徐教练');
  await schedule.deleteLesson(tap(second.id));
  await schedule.cancelTraining(tap(second.id));
  assert.match(modal.content, /全部 2 个时段.*历史版本.*保留/);
  assert.equal(calls.length, 3);
  modal.confirm = true;
  await Promise.all([schedule.cancelTraining(tap(second.id)), schedule.cancelTraining(tap(period.id))]);
  await dashboard.refresh();
  assert.deepEqual(calls.filter(call => call.method !== 'GET'), [{ path: cancel, method: 'POST', data: { revision: 2 } }]);
  assert.equal(calls.filter(call => call.path === path).length, 2);
  assert.equal(dashboard.data.agendaSummary, '1 节课');
  assert.equal(schedule.data.total, 1);
  assert.equal(schedule.data.expandedId, '');
  for (const unrelated of ['/api/admin/schedule?date=' + date, '/api/admin/context', '/api/admin/bookings', '/api/public/schedule'])
    assert.equal(staffReadAffected(cancel, unrelated), false);
});

test('远期内部训练可查看，常规课程仍受 30 天限制，过期版本取消失败后重新取回日程', async t => {
  const far = '2031-03-03';
  let revision = 2;
  const { modal, calls } = await login(t, 'ADMIN', path => {
    if (path === '/api/admin/context') return { data: { today: date, lastDate: '2031-02-04', coaches: [] } };
    if (path === '/api/admin/internal-trainings/n1/cancel') {
      revision++;
      return { statusCode: 409, data: { code: 'CONFLICT', message: '通知已更新' } };
    }
    assert.equal(path, '/api/admin/schedule?date=' + far + '&view=week&includeInternal=1');
    return { data: [{ ...period, date: far, revision, periodCount: 1 }] };
  });
  schedule.onLoad({ date: far });
  await schedule.load();
  assert.equal(schedule.data.agendaSummary, '内部训练 1 个时段');
  assert.equal(schedule.data.groups[0].date, far);
  assert.equal(schedule.data.hasNext, true);
  schedule.newClass();
  assert.equal(schedule.data.editor.date, date);
  schedule.closeEditor();
  modal.confirm = true;
  await schedule.cancelTraining(tap(period.id));
  assert.equal(schedule.data.saveError, '通知已更新');
  assert.equal(schedule.data.groups[0].lessons[0].revision, 3);
  assert.equal(calls.length, 4);
});

test('教练今天和本周均按时段与课程混排，展开计划复用数据，下拉可同步取消', async t => {
  let internalTrainings = [second, period];
  const { calls } = await login(t, 'COACH', path => {
    const today = path === '/api/coach/me/schedule?period=today&includeInternal=1';
    if (!today) assert.equal(path, '/api/coach/me/schedule?period=week&includeInternal=1');
    return { data: { from: date, to: today ? date : '2031-01-12', coachName: '张', lessons: [lesson], internalTrainings } };
  });
  await coach.loadPeriod('week');
  assert.deepEqual(coach.data.days[0].lessons.map(row => row.id), [period.id, lesson.id, second.id]);
  const row = coach.data.days[0].lessons[2];
  assert.equal(row.coaches, '张教练、徐教练');
  assert.equal(row.trainingPlan, '打击');
  coach.togglePlan({ currentTarget: { dataset: { key: row.key } } });
  assert.equal(coach.data.expandedPlan, row.key);
  await coach.loadPeriod('today');
  assert.equal(coach.data.days[0].lessons.length, 3);
  coach.setData({ authorized: true });
  internalTrainings = [];
  await coach.onPullDownRefresh();
  assert.deepEqual(coach.data.days[0].lessons.map(item => item.id), [lesson.id]);
  assert.equal(calls.length, 3);
  await coach.loadPeriod('week');
  assert.deepEqual(coach.data.days[0].lessons.map(item => item.id), [lesson.id]);
  assert.equal(calls.length, 4);
});
