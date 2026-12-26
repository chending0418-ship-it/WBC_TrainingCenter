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

export async function renderCover(canvas: WechatMiniprogram.Canvas, card: CourseCard) {
  const { course, currentWeek } = card;
  const labels = lessonLabels(course);
  canvas.width = 1000;
  canvas.height = 800;
  const ctx = canvas.getContext('2d');
  const photo = canvas.createImage();
  await new Promise<void>((resolve, reject) => {
    photo.onload = () => resolve();
    photo.onerror = reject;
    photo.src = '/pages/entry/images/baseball.jpg';
  });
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
  const parts = Array.from(location);
  while (parts.length && ctx.measureText(parts.join('') + '…').width > 880) parts.pop();
  ctx.fillText(ctx.measureText(location).width <= 880 ? location : parts.join('') + '…', 60, 735);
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
  return new Promise<string>((resolve, reject) => wx.canvasToTempFilePath({
    canvas, width: 1000, height: 800, destWidth: 1000, destHeight: 800, fileType: 'jpg', quality: 0.94,
    success: result => resolve(result.tempFilePath), fail: reject
  }));
}
