import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mergeNoticeWarnings, trainingTimeWarning } from '../src/training-notice-time.ts';

const check = (text: string) => trainingTimeWarning(text, 180);
const over = '排课 180 分钟，分项合计 240 分钟，超出 60 分钟，请核对。';

test('三小时排课写四小时，准确标明超出 60 分钟', () => {
  for (const plan of [
    '热身30mins\n防守90分钟\n打击2小时',
    '上午9:00-12:00\n热身30MINS、传球1小时30分、分组打击2小时',
    '热身半小时，场配1个半小时，打击两小时',
    '跑垒 1.5 小时；传球 30 min；打击 2h',
    '09:00–10:00热身\n10:00至11:30内野\n11:30到13:00 控球',
    '9：00～10：00热身60分钟 10:00-13:00打击180分钟',
    '热身30分钟，投球1小时，打击2小时，休息30分钟，合计4小时'
  ]) assert.equal(check(plan), over, plan);
});

test('总体时段、明确合计、同时分组和已含的休息都不重复计时', () => {
  for (const plan of [
    '上午9:00–12:00\n热身30分钟，投球90分钟，场配60分钟',
    '9:00-12:00（180分钟）\n热身30分钟，防守150分钟，合计180分钟',
    '热身30分钟\n传球1小时（含休息10分钟）\n打击90分钟',
    '热身30分钟\n传球1小时（休息10分钟）\n打击90分钟',
    '热身30分钟，打击150分钟（中间休息10分钟）',
    '第一部分120分钟（含投球60分钟，接球60分钟）\n第二部分守备60分钟',
    '09:00–12:00（含休息10分钟）\n热身60分钟,练习120分钟',
    '训练 09:00 - 12:00，180分钟\n热身30分钟，守备90分钟，模拟实战60分钟',
    '训练时间9:00-12:00\n09:00-10:00 热身 60分钟\n10:00-12:00守备120分钟',
    'A组 9:00-12:00 打击；B组 9:00-12:00 守备',
    '热身30分钟；其他项目时长未写',
    '热身➕传接球30mins\n基本功：分成两组\n1️⃣夹杀➕垒间传球\n2️⃣地滚球传杀➕高飞球沟通30mins\n场配60mins\n暗号配合60mins',
    ''
  ]) assert.equal(check(plan), '', plan);
});

test('分组、重叠、时长范围有歧义则请核对，不直接断言超时', () => {
  for (const plan of [
    'A组打击120分钟\nB组守备120分钟',
    '分成两组：1️⃣投球120分钟 2️⃣守备120分钟',
    '分组练习：投手120分钟，野手120分钟',
    'A组打击120分钟、B组守备120分钟',
    '上午9:00-11:00投球\n10:00-12:00跑垒',
    '热身20-30分钟，综合训练160分钟',
    '打击90分钟，守备每组60分钟'
  ]) {
    assert.match(check(plan), /核对/);
    assert.doesNotMatch(check(plan), /超出/);
  }
  assert.match(check('9:00-13:00'), /原稿标注 240 分钟，超出 60 分钟/);
  assert.match(check('热身，打击，合计2小时'), /相差 60 分钟/);
});

test('优先保留确定的计算，合并并去除模型重复提示', () => {
  assert.equal(mergeNoticeWarnings(over, '时长不符，请核对。请核对守备分组。'), over + '请核对守备分组。');
  assert.equal(mergeNoticeWarnings(over, over), over);
  assert.equal(mergeNoticeWarnings('', '请确认进攻暗号。'), '请确认进攻暗号。');
});
