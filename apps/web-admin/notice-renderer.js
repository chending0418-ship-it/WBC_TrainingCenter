import { time, weekday, weekdays } from './ui.js';
import { storedLayer, trackLayer } from './notice-storage.js';

// Club edition. Positions use the approved 1080-wide layout; the download is 2×.
// The header includes the club photograph and wordmark, but no schedule data.
const ink = '#211c1b', wine = '#7b2130', cream = '#fffaee';
const sans = '"PingFang SC","Microsoft YaHei",sans-serif';
const serif = '"Songti SC",SimSun,serif';
const digits = '"DIN Alternate","Arial Narrow",Arial,sans-serif';
let header;

function loadHeader() {
  if (!header) {
    const image = new Image();
    image.src = new URL('./club-header.webp', import.meta.url).href;
    header = image.decode().then(() => image).catch(() => {
      header = null;
      throw new Error('通知图片加载失败，请重新打开。');
    });
  }
  return header;
}

function lines(ctx, value, width) {
  // A slight fit keeps a final punctuation mark or character off a line of its own.
  if (ctx.measureText(value).width <= width * 1.055) return [value];
  const result = [];
  let line = '';
  for (const char of value) {
    if (line && ctx.measureText(line + char).width > width) {
      const chars = [...line];
      const tail = /[，。、！？；：）」》】”’]/u.test(char) && chars.length > 1 ? chars.pop() : '';
      result.push(chars.join('').trimEnd());
      line = tail;
    }
    line += char;
  }
  if (line) result.push(line);
  if (result.length > 1 && result.at(-1).length <= 3) {
    const tail = result.splice(-2).join('');
    const split = Math.ceil(tail.length / 2);
    const clause = [...tail.matchAll(/[，、；：]/gu)].map(m => m.index + 1)
      .filter(k => k >= 4 && k <= tail.length - 4).sort((a, b) => Math.abs(a - split) - Math.abs(b - split))[0];
    const k = clause || [...tail].slice(0, Math.ceil([...tail].length / 2)).join('').length;
    result.push(tail.slice(0, k), tail.slice(k));
  }
  return result;
}

function layout(ctx, lessons) {
  const { coachName, venue } = lessons[0];
  ctx.font = '600 43px ' + sans;
  const venues = lines(ctx, venue, 490);
  const coaches = lines(ctx, coachName.split('、').join('　'), 326);
  const band = 147 + 54 * (Math.max(venues.length, coaches.length) - 1);
  let y = 467 + band;
  const sections = lessons.map((lesson, i) => {
    if (i) y += 117;
    const start = time(lesson.startsAt), end = time(lesson.endsAt);
    const part = start < '06:00' ? '清晨' : start < '12:00' ? '上午' : start < '18:00' ? '下午' : '晚间';
    const top = y;
    y += 80;
    const rows = lesson.items.map(({ title, details }, index) => {
      if (title.length > 18 || details.length > 3 || details.some(line => line.length > 60)) {
        throw new Error('请将项目名称控制在 18 字内，说明最多 3 行，每行不超过 60 字。');
      }
      if (index) y += 63;
      ctx.font = '600 30.6px ' + sans;
      const headings = lines(ctx, title, 234);
      ctx.font = '300 27.6px ' + sans;
      const body = details.flatMap(text => lines(ctx, text, 600));
      const row = { y, headings, body };
      y += (Math.max(headings.length, body.length, 1) - 1) * 39.5;
      return row;
    });
    return { part, start, end: end === '00:00' ? '24:00' : end, top, rows };
  });
  if (y + 124 > 3700) throw new Error('内容过长，请精简说明或分节生成。');
  return { sections, venues, coaches, band, height: Math.ceil(y + 124) };
}

// Match the approved four-character heading, then fit the actual course name.
// A combined poster lists different titles in chronological order.
function drawTitle(ctx, lessons) {
  const names = [...new Set(lessons.map(lesson => lesson.title))];
  ctx.save();
  ctx.fillStyle = cream;
  const width = 432;
  for (let size = 100; size >= 12; size -= 1) {
    ctx.font = '900 ' + size + 'px ' + serif;
    ctx.letterSpacing = (size >= 70 ? 8 : size >= 42 ? 2 : 0) + 'px';
    const single = names.length === 1 && ctx.measureText(names[0]).width <= width * 1.015;
    if (names.length === 1 && size >= 50 && !single) continue;
    const rows = single ? names : names.flatMap(name => lines(ctx, name, width));
    const step = size * 1.14;
    if (step * rows.length > 141) continue;
    rows.forEach((row, i) => ctx.fillText(row, 76, 178 + size * 0.35 + (i - (rows.length - 1) / 2) * step, width));
    break;
  }
  ctx.restore();
}

function drawDate(ctx, date) {
  const [year, month, day] = date.split('-');
  const parts = [year, '年', String(Number(month)), '月', String(Number(day)), '日'];
  const font = i => i % 2 ? 'bold 38px ' + serif : 'bold 52px ' + digits;
  ctx.save();
  ctx.translate(79, 318);
  const length = parts.reduce((width, t, i) => {
    ctx.font = font(i);
    return width + ctx.measureText(t).width + 7;
  }, 120);
  ctx.scale(Math.min(1, 456 / length), 1);
  let x = 0;
  ctx.fillStyle = cream;
  parts.forEach((part, i) => {
    ctx.font = font(i);
    ctx.fillText(part, x, i % 2 ? -4 : 0);
    x += ctx.measureText(part).width + 7;
  });
  ctx.fillStyle = '#ae7d61';
  ctx.fillRect(x + 18, -34, 1.6, 34);
  ctx.fillStyle = '#f6d6a8';
  ctx.fillText(weekdays[weekday(date)], x + 42, -3);
  ctx.restore();
}

function paintLayer(canvas, lessons) {
  const ctx = canvas.getContext('2d');
  const { sections, venues, coaches, band, height } = layout(ctx, lessons);
  canvas.width = 2160;
  canvas.height = height * 2;
  ctx.scale(2, 2);
  function box(x, y, w, h, color) {
    ctx.fillStyle = color;
    ctx.fillRect(x, y, w, h);
  }
  function text(value, x, y, font, color, width) {
    ctx.font = font;
    ctx.fillStyle = color;
    ctx.fillText(value, x, y, width);
  }
  drawTitle(ctx, lessons);
  drawDate(ctx, lessons[0].date);
  box(0, 367, 1080, band, '#f4eee5');
  box(0, 367 + band, 1080, height - 367 - band, '#fffdf9');
  box(605, 406, 1.4, band - 77, '#cdbcaa');
  ctx.letterSpacing = '3px';
  text('训练场地', 80, 419, '600 24px ' + sans, wine, 200);
  text('教练员', 683, 419, '600 24px ' + sans, wine, 200);
  ctx.letterSpacing = '0px';
  venues.forEach((line, i) => text(line, 78, 478 + i * 54, '600 43px ' + sans, ink, 490));
  coaches.forEach((line, i) => text(line, 681, 478 + i * 54, '600 43px ' + sans, ink, 326));
  for (const { part, start, end, top, rows } of sections) {
    text(part, 79, top, '900 42.5px ' + serif, wine, 100);
    text(start, 195, top + 1, 'bold 57px ' + digits, wine, 125);
    box(335, top - 18, 41, 2.5, wine);
    text(end, 392, top + 1, 'bold 57px ' + digits, wine, 125);
    box(550, top - 18, 450, 1.3, '#c2aca2');
    rows.forEach(({ y, headings, body }, i) => {
      text(String(i + 1).padStart(2,'0'), 80, y, 'italic 600 31px Baskerville,Georgia,serif', wine, 46);
      headings.forEach((line, j) => text(line, 138, y + 39.5 * j, '600 30.6px ' + sans, ink, 234));
      body.forEach((line, j) => text(line, 401, y + 39.5 * j, '300 27.6px ' + sans, '#302d2b', 600));
    });
  }
}

export async function drawTrainingNotice(canvas, lessons, ctx) {
  const [cover, layer] = await Promise.all([loadHeader(), storedLayer(ctx, lessons)]);
  if (layer) {
    const image = await createImageBitmap(layer);
    canvas.width = image.width;
    canvas.height = image.height;
    canvas.getContext('2d').drawImage(image, 0, 0);
    image.close();
  } else {
    paintLayer(canvas, lessons);
    trackLayer(canvas, () => {
      const surface = document.createElement('canvas');
      paintLayer(surface, lessons);
      return surface;
    });
  }
  const context = canvas.getContext('2d');
  context.save();
  context.setTransform(1, 0, 0, 1, 0, 0);
  context.globalCompositeOperation = 'destination-over';
  context.drawImage(cover, 0, 0);
  context.restore();
}
