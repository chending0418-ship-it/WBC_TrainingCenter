export type AlbumSetting = 'miniapp' | 'system';
export type AlbumFeedback = { message: string; setting?: AlbumSetting };

const systemHelp: AlbumFeedback = {
  message: '请在手机设置中允许微信添加照片，返回后再点「保存到相册」。', setting: 'system'
};
const miniappHelp: AlbumFeedback = {
  message: '请在小程序设置中开启「添加到相册」，返回后再点「保存到相册」。', setting: 'miniapp'
};

function systemDenied() {
  try { return wx.getAppAuthorizeSetting?.().albumAuthorized === 'denied'; }
  catch { return false; }
}

async function saveFailure(error: unknown): Promise<AlbumFeedback> {
  const data = error as { errMsg?: string; errno?: number } | undefined;
  const message = data?.errMsg || '';
  if (data?.errno === 112 || /scope is not declared|privacy api banned/i.test(message)) {
    return { message: '小程序尚未获准写入相册。可先分享给文件传输助手，再从微信聊天中保存。' };
  }
  if (data?.errno === 104 || /privacy permission|privacy agreement|privacy authorization/i.test(message)) {
    return { message: '保存需要同意小程序隐私保护指引。可稍后重试，或直接分享图片。' };
  }
  if (/cancel/i.test(message)) return { message: '已取消保存，仍可直接分享图片。' };
  if (systemDenied() || /system permission denied|system auth den/i.test(message)) return systemHelp;
  const permissionDenied = data?.errno === 103 || /auth den(y|ied)|authorize no response|permission denied|no permission/i.test(message);
  try {
    const settings = await new Promise<WechatMiniprogram.AuthSetting>((resolve, reject) =>
      wx.getSetting({ success: res => resolve(res.authSetting), fail: reject }));
    if (settings['scope.writePhotosAlbum'] === false) return miniappHelp;
    if (settings['scope.writePhotosAlbum'] && permissionDenied) return systemHelp;
  } catch { /* Older clients may only provide the native error. */ }
  if (permissionDenied) return miniappHelp;
  return { message: '图片没有保存成功，请检查手机存储空间后重试，或直接分享图片。' };
}

// Let WeChat request write-only permission on the save tap, never on preview or share.
export async function savePosterToAlbum(filePath: string): Promise<AlbumFeedback | null> {
  try {
    await new Promise<void>((resolve, reject) => wx.saveImageToPhotosAlbum({
      filePath, success: () => resolve(), fail: reject
    }));
    return null;
  } catch (error) {
    return saveFailure(error);
  }
}

export async function openAlbumSetting(setting: AlbumSetting): Promise<AlbumFeedback> {
  try {
    if (setting === 'system') {
      await new Promise<void>((resolve, reject) =>
        wx.openAppAuthorizeSetting({ success: () => resolve(), fail: reject }));
    } else {
      const allowed = await new Promise<boolean>((resolve, reject) => wx.openSetting({
        success: res => resolve(!!res.authSetting['scope.writePhotosAlbum']), fail: reject
      }));
      if (!allowed) return miniappHelp;
      if (systemDenied()) return systemHelp;
    }
    return { message: '允许添加照片后，请再点「保存到相册」。' };
  } catch {
    return { message: setting === 'system'
      ? '请打开手机设置，允许微信添加照片后再保存。'
      : '请从小程序右上角「…」进入设置，开启「添加到相册」。' };
  }
}
