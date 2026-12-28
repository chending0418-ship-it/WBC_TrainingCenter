import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import { openAlbumSetting, savePosterToAlbum } from '../src/lib/poster-album.ts';

afterEach(() => { Reflect.deleteProperty(globalThis, 'wx'); });
const path = 'wxfile://tmp/poster.jpg';

function rejected(error: { errMsg: string; errno?: number }, allowed?: boolean, systemDenied = false) {
  Reflect.set(globalThis, 'wx', {
    saveImageToPhotosAlbum(o: WechatMiniprogram.SaveImageToPhotosAlbumOption) { o.fail?.(error); },
    getAppAuthorizeSetting: () => ({ albumAuthorized: systemDenied ? 'denied' : 'authorized' }),
    getSetting(o: WechatMiniprogram.GetSettingOption) {
      o.success?.({ errMsg: 'ok', authSetting: { 'scope.writePhotosAlbum': allowed } });
    }
  });
  return savePosterToAlbum(path);
}

test('点击保存立即交给微信写入当前原图，成功时无需查询权限', async () => {
  const files: string[] = [];
  Reflect.set(globalThis, 'wx', {
    saveImageToPhotosAlbum(o: WechatMiniprogram.SaveImageToPhotosAlbumOption) {
      files.push(o.filePath);
      o.success?.({ errMsg: 'saveImageToPhotosAlbum:ok' });
    }
  });
  const result = savePosterToAlbum(path);
  assert.deepEqual(files, [path]);
  assert.equal(await result, null);
});

test('拒绝写入或旧版微信只返回权限错误时，提供小程序设置入口', async () => {
  assert.equal((await rejected({errMsg: 'fail'}, false))?.setting, 'miniapp');
  for (const errMsg of ['auth deny', 'auth denied by user', 'no permission', 'authorize no response']) {
    assert.equal((await rejected({errMsg}))?.setting, 'miniapp');
  }
  assert.equal((await rejected({errMsg: 'fail', errno: 103}))?.setting, 'miniapp');
});

test('系统禁止微信写入，或小程序已允许仍报无权限时，提供手机设置入口', async () => {
  assert.equal((await rejected({errMsg: 'fail'}, false, true))?.setting, 'system');
  assert.equal((await rejected({errMsg: 'fail system permission denied'}))?.setting, 'system');
  assert.equal((await rejected({errMsg: 'auth denied'}, true))?.setting, 'system');
});

test('隐私接口未声明或被微信关闭，提示从聊天保存，不让用户反复修改设置', async () => {
  for (const error of [{errMsg: 'fail', errno: 112}, {errMsg: 'fail appid privacy api banned'},
    {errMsg: 'fail api scope is not declared in the privacy agreement'}]) {
    const result = await rejected(error, false, true);
    assert.match(result!.message, /文件传输助手/);
    assert.equal(result?.setting, undefined);
  }
});

test('不同意隐私指引、取消或文件写入失败时不误导用户修改权限', async () => {
  assert.match((await rejected({errMsg: 'fail', errno: 104}, false))!.message, /隐私保护指引/);
  assert.match((await rejected({errMsg: 'fail cancel'}, false))!.message, /已取消/);
  const failed = await rejected({errMsg: 'fail write error'}, true);
  assert.equal(failed?.setting, undefined);
  assert.match(failed!.message, /重试/);
});

test('从设置返回后按实际结果给出下一步，不自动写入', async () => {
  let allowed = false;
  let systemDenied = false;
  const actions: string[] = [];
  Reflect.set(globalThis, 'wx', {
    openSetting(o: WechatMiniprogram.OpenSettingOption) {
      actions.push('miniapp');
      o.success?.({ errMsg: 'ok', authSetting: { 'scope.writePhotosAlbum': allowed } });
    },
    getAppAuthorizeSetting: () => ({ albumAuthorized: systemDenied ? 'denied' : 'authorized' }),
    openAppAuthorizeSetting(o: WechatMiniprogram.OpenAppAuthorizeSettingOption) {
      actions.push('system');
      o.success?.({ errMsg: 'ok' });
    },
    saveImageToPhotosAlbum() { actions.push('save'); }
  });
  assert.equal((await openAlbumSetting('miniapp')).setting, 'miniapp');
  allowed = true;
  assert.match((await openAlbumSetting('miniapp')).message, /再点/);
  systemDenied = true;
  assert.equal((await openAlbumSetting('miniapp')).setting, 'system');
  assert.match((await openAlbumSetting('system')).message, /再点/);
  assert.deepEqual(actions, ['miniapp', 'miniapp', 'miniapp', 'system']);
});

test('客户端不能跳转时说明如何手动打开设置', async () => {
  Reflect.set(globalThis, 'wx', {});
  assert.match((await openAlbumSetting('miniapp')).message, /右上角/);
  assert.match((await openAlbumSetting('system')).message, /手机设置/);
});
