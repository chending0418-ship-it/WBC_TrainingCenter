import assert from 'node:assert/strict';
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
