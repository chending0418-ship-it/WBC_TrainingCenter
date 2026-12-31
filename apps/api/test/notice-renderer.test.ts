import assert from 'node:assert/strict';
import { test } from 'node:test';

const { paintLayer } = await import(new URL('../../web-admin/notice-renderer.js', import.meta.url).href);

// Record the actual line breaks passed to Canvas with deterministic glyph widths.
function render(title: string, coachName: string, details: string[] = [], channels?: object) {
  const drawn: { value: string; x: number; y: number }[] = [];
  const images: { source: object; x: number; y: number; width: number; height: number }[] = [];
  const ctx = {
    font: '', letterSpacing: '0px',
    measureText(text: string) {
      const size = parseFloat(this.font.split(' ')[1]);
      const width = [...text].reduce((w, ch) =>
        w + size * (ch.charCodeAt(0) < 128 ? 0.5 : 1) + parseFloat(this.letterSpacing), 0);
      return { width };
    },
    fillText(value: string, x: number, y: number) { drawn.push({ value, x, y }); },
    drawImage(source: object, ...args: number[]) {
      const [x, y, width, height] = args.slice(-4);
      images.push({ source, x, y, width, height });
    },
    fillRect() {}, save() {}, scale() {}, restore() {}, translate() {}
  };
  const canvas = { getContext: () => ctx, width: 0, height: 0 };
  paintLayer(canvas, [{
    date: '2026-12-31', startsAt: '2026-12-31T10:00:00Z', endsAt: '2026-12-31T11:30:00Z',
    title, venue: '训练场地', coachName, items: [{ title, details }]
  }], channels);
  const at = (x: number) => drawn.filter(t => t.x === x && t.y > 90).map(t => t.value);
  return { title: at(76), coaches: at(681), headings: at(138), body: at(401), drawn, images, canvas };
}

test('仅独立训练通知另留视频号页脚，正文不移动，原码等比放在末行下方右侧', () => {
  const channels = {};
  const details = ['收齐训练器材。', '复盘跑垒判断和守备配合，记录下一次合练需要调整的细节。'];
  const regular = render('合练', '林教练', details);
  const manual = render('合练', '林教练', details, channels);
  assert.equal(regular.images.length, 0);
  assert.deepEqual(manual.drawn.slice(0, regular.drawn.length), regular.drawn);
  assert.equal(manual.images.length, 1);
  const code = manual.images[0];
  assert.equal(code.source, channels);
  assert.equal(code.width, code.height);
  assert.ok(code.x > manual.canvas.width / 4 && code.x + code.width < manual.canvas.width / 2);
  assert.ok(code.y > regular.drawn.at(-1)!.y + 50 && code.y + code.height < manual.canvas.height / 2);
  assert.ok(manual.drawn.some(row => row.value.includes('视频号') && row.x < code.x));
});

test('课程名称与无说明的训练项目完整显示英文单词', () => {
  const text = 'minibaseball 赛前合训';
  const r = render(text, '林教练');
  assert.deepEqual(r.title, ['minibaseball', '赛前合训']);
  assert.deepEqual(r.headings, [text]);
});

test('多个姓名只在姓名间换行，标题重新分行时保留年龄组之间的空格', () => {
  const r = render('防守1h 打击1h U9 U10队员', '林教练、张教练、王鹏');
  assert.deepEqual(r.coaches, ['林教练　张教练', '王鹏']);
  assert.deepEqual(r.title, ['防守1h 打击1h', 'U9 U10队员']);
  assert.deepEqual(render('元旦集训', '张教练、Alex Lee').coaches, ['张教练', 'Alex Lee']);
});

test('有说明的窄列与长句保留单词、标点和完整人名', () => {
  const r = render('minibaseball赛前合训', 'Christopher Alexander、王教练', [
    '训练前准备器材并检查场地，随后进行minibaseball攻防练习。'
  ]);
  assert.deepEqual(r.coaches, ['Christopher Alexander', '王教练']);
  assert.ok(r.headings.some(line => line.includes('minibaseball')));
  assert.ok(r.body.some(line => line.includes('minibaseball')));
  assert.equal(r.body.join(''), '训练前准备器材并检查场地，随后进行minibaseball攻防练习。');
  assert.ok(r.body.every(line => !/^[，。]/.test(line)));
});
