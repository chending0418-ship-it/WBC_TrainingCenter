import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { coursePath, shareKey } from '../src/lib/course-share.ts';

test('微信卡片、图片入口及扫码传入同一班次的分享标识', () => {
  const key = '0_12-A3456789abcdef0123456789ABC';
  assert.equal(shareKey({ key }), key);
  assert.equal(shareKey({ scene: key.replace('_', '%5F') }), key);
  assert.equal(shareKey({ key, scene: 'other' }), key);
  assert.equal(coursePath(shareKey({ scene: key })), '/pages/shared-class/index?key=' + key);
});

test('不把缺失、异常编码或带其他参数的链接当成有效分享', () => {
  for (const scene of [undefined, '', '%zz', 'abc', 'a'.repeat(33), 'a'.repeat(31) + '&']) {
    assert.equal(shareKey({ scene }), '');
  }
});

test('跨周的卡片封面和分享图使用同一班次信息，长教练名单不挤掉训练场地', async t => {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      return next(specifier.startsWith('.') && !specifier.endsWith('.ts') ? specifier + '.ts' : specifier, context);
    }
  });
  t.after(() => { hooks.deregister(); Reflect.deleteProperty(globalThis, 'wx'); });
  const { renderCover } = await import('../src/lib/course-card.ts');
  const card = { key: 'test', currentWeek: false, course: {
    title: '打击专项训练', classKind: 'SMALL', capacity: 10, bookedCount: 2, coachName: '李晨、王悦、林明',
    venue: '三号打击道', startsAt: '2031-01-06T02:00:00Z', endsAt: '2031-01-06T03:00:00Z'
  } };
  const texts: string[] = [];
  const ctx = {
    fillText(value: string) { texts.push(value); },
    measureText(value: string) { return { width: Array.from(value).length * parseFloat(this.font.replace('bold ', '')) }; },
    font: '', createLinearGradient: () => ({ addColorStop() {} }),
    drawImage() {}, fillRect() {}, beginPath() {}, moveTo() {}, arcTo() {}, closePath() {}, fill() {},
    save() {}, arc() {}, clip() {}, restore() {}
  };
  const canvas = {
    getContext: () => ctx,
    createImage: () => ({ width: 1000, height: 800, set src(_value: string) { this.onload(); } })
  };
  Reflect.set(globalThis, 'wx', { canvasToTempFilePath: ({ success }) => success({ tempFilePath: 'poster.jpg' }) });
  for (const codePath of [undefined, 'code.jpg']) {
    texts.length = 0;
    await renderCover(canvas, card, codePath);
    for (const label of ['1月6日　周一', '10:00–11:00', '余 8/10 位', '李晨教练、王悦教练、林明教练', '三号打击道'])
      assert.ok(texts.includes(label), label);
    if (codePath) assert.ok(texts.includes(card.course.title) && texts.includes('精品小团课'));
    assert.doesNotMatch(texts.join(''), /登录后|新课通知|新课开放预约|审核通过/);
  }
});
