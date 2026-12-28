import type { CourseCard, SharedCourse } from '../../../../packages/shared/contracts.js';
import { coachLabel } from './coach-avatar';
import { dateLabel, localTimestamp, timeRange } from './display';
import { dayOfWeek, weekdays } from './staff';

export function lessonLabels(course: SharedCourse) {
  const date = localTimestamp(course.startsAt).slice(0, 10);
  return {
    day: dateLabel(date) + '　' + weekdays[dayOfWeek(date)],
    when: timeRange(course.startsAt, course.endsAt),
    coach: coachLabel(course.coachName),
    kind: course.classKind === 'SMALL' ? '精品小团课' : '大团队训练',
    seats: '余 ' + (course.capacity - course.bookedCount) + '/' + course.capacity + ' 位'
  };
}

function loadImage(canvas: WechatMiniprogram.Canvas, src: string) {
  return new Promise<WechatMiniprogram.Image>((resolve, reject) => {
    const image = canvas.createImage();
    image.onload = () => resolve(image);
    image.onerror = reject;
    image.src = src;
  });
}

function fit(ctx: WechatMiniprogram.CanvasRenderingContext.CanvasRenderingContext2D, text: string, width: number) {
  if (ctx.measureText(text).width <= width) return text;
  const parts = Array.from(text);
  while (parts.length && ctx.measureText(parts.join('') + '…').width > width) parts.pop();
  return parts.join('') + '…';
}

export async function renderCover(canvas: WechatMiniprogram.Canvas, card: CourseCard, codePath?: string) {
  const { course, currentWeek } = card;
  const labels = lessonLabels(course);
  canvas.width = 1000;
  canvas.height = codePath ? 1200 : 800;
  const ctx = canvas.getContext('2d');
  const photo = await loadImage(canvas, '/pages/entry/images/baseball.jpg');
  const height = photo.width * 0.8;
  ctx.drawImage(photo, 0, (photo.height - height) * 0.62, photo.width, height, 0, 0, 1000, 800);
  const shade = ctx.createLinearGradient(0, 0, 650, 900);
  shade.addColorStop(0, 'rgba(41,3,7,0.7)');
  shade.addColorStop(0.36, 'rgba(69,6,6,0.28)');
  shade.addColorStop(0.65, 'rgba(69,6,6,0)');
  ctx.fillStyle = shade;
  ctx.fillRect(0, 0, 1000, 800);
  const bottom = ctx.createLinearGradient(0, 800, 0, 528);
  bottom.addColorStop(0, 'rgba(33,3,6,0.79)');
  bottom.addColorStop(1, 'rgba(33,3,6,0)');
  ctx.fillStyle = bottom;
  ctx.fillRect(0, 528, 1000, 272);
  ctx.fillStyle = '#fff';
  ctx.font = currentWeek ? 'bold 72px sans-serif' : 'bold 120px sans-serif';
  ctx.fillText(currentWeek ? labels.day : '新课通知', 60, currentWeek ? 130 : 177);
  if (currentWeek) {
    ctx.font = 'bold 118px sans-serif';
    ctx.fillText(labels.when, 56, 274, 890);
  }
  ctx.font = 'bold 63px sans-serif';
  const location = currentWeek ? labels.coach + ' · ' + course.venue : '登录后查看班次';
  if (codePath && currentWeek && ctx.measureText(location).width > 880) {
    ctx.font = 'bold 48px sans-serif';
    ctx.fillText(fit(ctx, labels.coach, 880), 60, 670);
    ctx.fillText(fit(ctx, course.venue, 880), 60, 740);
  } else ctx.fillText(fit(ctx, location, 880), 60, 735);
  ctx.font = 'bold 60px sans-serif';
  const y = currentWeek ? 330 : 240;
  const x = 60, w = ctx.measureText(labels.seats).width + 48, h = 98, radius = 15;
  ctx.fillStyle = '#fff5e6';
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = '#531927';
  ctx.fillText(labels.seats, 84, y + 70);
  if (codePath) {
    const [logo, code] = await Promise.all([loadImage(canvas, '/pages/admin-share/wbc.png'), loadImage(canvas, codePath)]);
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 800, 1000, 400);
    ctx.save();
    ctx.beginPath();
    ctx.arc(86, 889, 30, 0, 2 * Math.PI);
    ctx.clip();
    ctx.drawImage(logo, 56, 859, 60, 60);
    ctx.restore();
    ctx.font = 'bold 36px sans-serif';
    ctx.fillStyle = '#761f32';
    ctx.fillText('WBC 训练助手', 134, 903);
    ctx.fillStyle = '#272327';
    ctx.font = 'bold 56px sans-serif';
    const title = currentWeek ? course.title : '新课开放预约';
    if (ctx.measureText(title).width > 560) ctx.font = 'bold 44px sans-serif';
    ctx.fillText(fit(ctx, title, 560), 56, 1006);
    ctx.font = '38px sans-serif';
    ctx.fillStyle = '#66595c';
    ctx.fillText(currentWeek ? labels.kind : '审核通过的家长可查看', 56, 1067);
    ctx.fillStyle = '#761f32';
    ctx.fillText('长按识码查看最新余位', 56, 1144);
    ctx.drawImage(code, 640, 842, 316, 316);
  }
  return new Promise<string>((resolve, reject) => wx.canvasToTempFilePath({
    canvas, width: canvas.width, height: canvas.height, destWidth: canvas.width, destHeight: canvas.height,
    fileType: 'jpg', quality: 0.94,
    success: result => resolve(result.tempFilePath), fail: reject
  }));
}

// Keep the raw code out of page data and remove it as soon as the canvas is exported.
export async function renderPoster(canvas: WechatMiniprogram.Canvas, card: CourseCard, image: string) {
  const fs = wx.getFileSystemManager();
  const path = wx.env.USER_DATA_PATH + '/course-' + Date.now() + (image.startsWith('iVBOR') ? '.png' : '.jpg');
  await new Promise<void>((resolve, reject) => fs.writeFile({
    filePath: path, data: image, encoding: 'base64', success: () => resolve(), fail: reject
  }));
  try { return await renderCover(canvas, card, path); }
  finally { fs.unlink({ filePath: path }); }
}
