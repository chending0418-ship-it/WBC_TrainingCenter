import { config } from './config';

export function coachLabel(name: string) {
  return name.split('、').map(part => part.trim()).filter(Boolean)
    .map(part => part.endsWith('教练') ? part : part + '教练').join('、');
}

export function coachIdentity(name: string, key?: string | null, surname?: string) {
  return {
    label: coachLabel(name),
    initial: surname || Array.from(name.trim())[0] || '教',
    avatarUrl: key ? config.apiBase + '/api/coach-avatars/' + encodeURIComponent(key) : ''
  };
}

export async function chooseCoachPhoto() {
  const selection = await wx.chooseMedia({ count: 1, mediaType: ['image'], sizeType: ['compressed'] });
  const src = selection.tempFiles[0].tempFilePath;
  const photo = await wx.compressImage({ src, compressedWidth: 720, quality: 75 });
  const image = await new Promise<string>((resolve, reject) => wx.getFileSystemManager().readFile({
    filePath: photo.tempFilePath, encoding: 'base64',
    success: result => resolve(String(result.data)), fail: reject
  }));
  if (image.length > 500000) throw Error('请选择较小的照片');
  return { image, preview: photo.tempFilePath };
}
