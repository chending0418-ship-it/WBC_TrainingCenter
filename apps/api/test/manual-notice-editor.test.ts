import assert from 'node:assert/strict';
import { test } from 'node:test';

const { freshNotice, cleanPlan, twoPeriods, checkTimes, noticeData } =
  await import(new URL('../../web-admin/manual-notice.js', import.meta.url).href);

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

test('手动模式用所填日期和教练排图，不带入班次、模型原稿或登录资料', () => {
  const draft = freshNotice('2027-01-01');
  assert(noticeData(draft).error);
  Object.assign(draft, { title: ' U10 训练计划 ', venue: '一号训练场', coachName: '徐教练，张教练, Alex Lee',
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
  for (const key of ['title', 'venue', 'coachName', 'date']) assert(noticeData({ ...draft, [key]: ' ' }).error);
  assert(noticeData({ ...draft, date: '2027-02-29' }).error);
  draft.periods[1].items[0].title = ' ';
  assert(noticeData(draft).error);
  assert.equal(draft.periods[0].items[0].details.length, 3);
});
