import assert from 'node:assert/strict';
import { test } from 'node:test';

const { freshNotice, cleanPlan, twoPeriods, checkTimes, noticeData, noticeSnapshot, noticePayload } =
  await import(new URL('../../web-admin/manual-notice.js', import.meta.url).href);
const { weeklyAgenda, classTable } = await import(new URL('../../web-admin/schedule.js', import.meta.url).href);

test('新通知默认入日程，旧稿和另存副本仅保存通知，勾选状态只随通知版本提交', () => {
  const draft = freshNotice('2027-03-01');
  assert.equal(noticePayload({ revision: 0, draft }).scheduled, true);
  assert.equal(noticePayload({ revision: 0, scheduled: false, draft }).scheduled, false);
  assert.equal(noticePayload({ revision: 2, draft }).scheduled, false);
  const current = { revision: 3, scheduled: true, draft };
  assert.deepEqual(noticePayload(current, true), { revision: 0, scheduled: false, draft: noticeSnapshot(draft) });
  assert.deepEqual(noticePayload(current), { revision: 3, scheduled: true, draft: noticeSnapshot(draft) });
  assert(!('scheduled' in noticeSnapshot(draft)));
});

test('工作台按原顺序显示内部训练，班次统计和预约操作仅适用于课程', () => {
  const internal = {
    id: 'a-0', noticeId: 'a', type: 'INTERNAL', title: '<U10>', date: '2027-03-01',
    startsAt: '2027-03-01T01:00:00Z', endsAt: '2027-03-01T04:00:00Z', venue: '一号训练场', coachName: '李、徐'
  };
  const afternoon = { ...internal, id: 'a-1', startsAt: '2027-03-01T06:00:00Z', endsAt: '2027-03-01T08:00:00Z' };
  const lesson = { type: 'GROUP', bookable: true, bookedCount: 4, classKind: 'LARGE' };
  const privateLesson = { type: 'PRIVATE' };
  const agenda = weeklyAgenda([internal, lesson, { type: 'GROUP', bookable: false }, afternoon, privateLesson]);
  assert.deepEqual(agenda.rows, [internal, lesson, afternoon, privateLesson]);
  assert.deepEqual(agenda.groups, [lesson]);
  assert.equal(agenda.total, '2 节课 · 内部训练 2 个时段');
  assert.equal(weeklyAgenda([lesson]).total, '1 节课');
  assert.equal(weeklyAgenda([internal, afternoon]).total, '内部训练 2 个时段');
  for (const result of [classTable([internal], internal.date), classTable([internal], undefined, true)]) {
    assert.match(result.value, /内部训练/);
    assert.match(result.value, /09:00–12:00/);
    assert.match(result.value, /&lt;U10&gt;/);
    assert.match(result.value, /李教练、徐教练/);
    assert.match(result.value, /data-internal-training="a-0"/);
    assert.doesNotMatch(result.value, /undefined|NaN|data-delete|data-training-notice|课时费用|编辑班次|再来一课|转换课型|已停开/);
    assert.equal(result.value.match(/<td>/g)?.length, result.value.match(/<th /g)?.length);
  }
});

test('聊天原稿可直接粘贴，单独的下午训练不额外开时段', () => {
  const plan = cleanPlan('1月1号\\\r\nU10训练计划\\\n1\\. 热身+传球+快到手 30mins\\\n下午\\\n&#x20;开放式打击 180mins\\\n 1、触击球');
  assert.equal(plan, '1月1号\nU10训练计划\n1. 热身+传球+快到手 30mins\n下午\n开放式打击 180mins\n1、触击球');
  assert(twoPeriods(plan));
  assert(twoPeriods('【上午】\n投球\n【下午】\n打击'));
  assert(!twoPeriods('1月1号\nU10训练计划\n下午\n开放式打击 180mins'));
  assert(!twoPeriods('热身 30 分钟\n打击练习\n请下午带好球棒'));
});

test('缺少起止时间、顺序颠倒和重叠禁止出图，相邻时段可用', () => {
  const morning = { start: '09:00', end: '12:00' };
  assert(checkTimes([{ start: '', end: '12:00' }]));
  assert(checkTimes([{ start: '11:00', end: '' }]));
  assert(checkTimes([{ start: '12:00', end: '12:00' }]));
  assert(checkTimes([{ start: '12:01', end: '12:00' }]));
  assert(checkTimes([morning, { start: '11:30', end: '16:00' }]));
  assert.equal(checkTimes([morning, { start: '12:00', end: '13:00' }]), '');
});

test('按所选系统教练顺序排图，不带入班次、模型原稿或登录资料', () => {
  const draft = freshNotice('2027-01-01');
  assert(noticeData(draft).error);
  Object.assign(draft, { title: ' U10 训练计划 ', venue: '一号训练场', coaches: [
    { id: 'a', name: '徐教练' }, { id: 'b', name: '张教练' }, { id: 'c', name: 'Alex Lee' }],
    trainingPlan: '原稿', periods: [
      { start: '09:00', end: '12:00', items: [{ title: '投手牵制', details: [' A组 ', ' ', 'B组'] }] },
      { start: '13:00', end: '16:00', items: [{ title: '开放式打击', details: [] }] }
    ] });
  const { lessons, error } = noticeData(draft);
  assert.equal(error, '');
  assert.equal(lessons[0].title, 'U10 训练计划');
  assert.equal(lessons[0].coachName, '徐教练、张教练、Alex Lee');
  assert.deepEqual(lessons[0].items[0].details, ['A组', 'B组']);
  assert.equal(lessons[1].date, '2027-01-01');
  assert.equal(new Date(lessons[1].endsAt).toISOString(), '2027-01-01T08:00:00.000Z');
  assert(!('id' in lessons[0]) && !('trainingPlan' in lessons[0]));
  for (const key of ['title', 'venue', 'date']) assert(noticeData({ ...draft, [key]: ' ' }).error);
  assert(noticeData({ ...draft, coaches: [], coachName: '手填姓名' }).error);
  assert(noticeData({ ...draft, date: '2027-02-29' }).error);
  draft.periods[1].items[0].title = ' ';
  assert(noticeData(draft).error);
  assert.equal(draft.periods[0].items[0].details.length, 3);
});

test('已存通知保留原稿和手改项目，不引用可变表单或多余的教练资料', () => {
  const draft = freshNotice('2027-01-01');
  Object.assign(draft, {
    title: ' 合训 ', venue: ' 一号训练场 ', coaches: [{ id: 'c', name: 'Alex Lee', introduction: '教练介绍' }],
    trainingPlan: ' 传球30分钟\r\n打击30分钟 ', edited: true, warning: '请核对用时',
    periods: [{ start: '09:00', end: '10:00', items: [{ title: ' 传球 ', details: [' 两人一组 ', ''] }] }]
  });
  const saved = noticeSnapshot(draft);
  assert.deepEqual(saved.coaches, [{ id: 'c', name: 'Alex Lee' }]);
  assert.equal(saved.trainingPlan, '传球30分钟\n打击30分钟');
  assert.deepEqual(saved.periods[0].items, [{ title: '传球', details: ['两人一组'] }]);
  assert.equal(saved.warning, '请核对用时');
  assert.equal(saved.edited, true);
  assert.deepEqual(noticeSnapshot(saved), saved);
  assert.deepEqual(noticeData(draft), noticeData(saved));
  draft.coaches.pop();
  draft.periods[0].items[0].title = '接球';
  assert.equal(saved.coaches.length, 1);
  assert.equal(saved.periods[0].items[0].title, '传球');
});
