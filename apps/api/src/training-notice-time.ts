const period = /(?<!\d)([01]?\d|2[0-3]):([0-5]\d)\s*[-—–~至到]+\s*([01]?\d|2[0-3]):([0-5]\d)(?!\d)/g;
const duration = /(\d+(?:\.\d+)?)\s*(?:个?\s*(小时|h(?:ours?)?)(?:\s*(\d+)\s*分(?:钟)?)?|分(?:钟)?(?!组|成)|min(?:ute)?s?)/g;
const heading = /^(?:上午|下午|晚上|全天|早上|训练|课程|安排|时间|为|时段|时长|计划|通知|总|共|计|合|全程|[\s:()【】])*$/;
const total = /(?:总时长|总时间|合计|总计|共计|总共|共|全程|时长)\s*:?\s*$/;
const group = /(?:[a-z一二三四甲乙丙丁\d]组|同时|并行|分组(?:练习|进行|同时|轮换|:)|分成[两一二三四\d]组|同步进行|各组)/;

function normalize(plan: string) {
  return plan.normalize('NFKC').toLowerCase()
    .replace(/[一二两三四五六七八九](?=(?:个半|个)?小时)/g, n => String('一二三四五六七八九'.indexOf(n === '两' ? '二' : n) + 1))
    .replace(/(\d+)个半小时/g, '$1.5小时').replace(/半小时/g, '30分钟')
    .replace(/(\d+)小时半/g, '$1.5小时')
    .replace(/\((?:包含|含|其中|[^()]*?(?:休息|间歇|补水|喝水))[^()]*\)/g, '');
}

// Take a union of explicit periods. A group practising concurrently or a rest
// inside a longer exercise must not increase the scheduled elapsed time.
function elapsed(ranges: [number, number][]) {
  let minutes = 0;
  let end = 0;
  let overlap = false;
  for (const [a, b] of ranges.sort(([a], [b]) => a - b)) {
    if (a < end) overlap = true;
    minutes += Math.max(0, b - Math.max(a, end));
    end = Math.max(end, b);
  }
  return { minutes, overlap };
}

export function trainingTimeWarning(plan: string, scheduled: number): string {
  const text = normalize(plan);
  const ranges: [number, number][] = [];
  const headers: [number, number][] = [];
  const totals: number[] = [];
  let timedItems = 0;
  let sum = 0;
  let uncertain = /\d\s*[-~至到]\s*\d+\s*(?:分|小时|min)|每组\s*\d+\s*(?:分|小时|min)/.test(text);
  for (const line of text.split(/[\r\n,;。]/)) {
    const spans: [number, number][] = [];
    const rest = line.replace(period, (_, h1, m1, h2, m2) => {
      const start = Number(h1) * 60 + Number(m1);
      const end = Number(h2) * 60 + Number(m2);
      if (end > start) spans.push([start, end]);
      else uncertain = true;
      return '';
    });
    const header = heading.test(rest.replace(duration, ''));
    (header ? headers : ranges).push(...spans);
    let minutes = 0;
    let count = 0;
    for (const match of rest.matchAll(duration)) {
      const prefix = rest.slice(0, match.index);
      if (/(?:包含|含|其中|内含)\s*(?:休息|间歇|补水|喝水)?\s*$/.test(prefix)) continue;
      const value = Number(match[1]) * (match[2] ? 60 : 1) + Number(match[3] ?? 0);
      if (!Number.isSafeInteger(value) || value < 1 || value > 1440) uncertain = true;
      else if (total.test(prefix) || (header && (spans.length || rest.trim() !== match[0].trim()
        || headers.some(([start, end]) => end - start === value)))) totals.push(value);
      else {
        minutes += value;
        count++;
      }
    }
    if (!minutes) continue;
    if (spans.length) {
      if (elapsed(spans).minutes !== minutes) uncertain = true;
    } else {
      sum += minutes;
      timedItems += count;
    }
  }
  const stated = elapsed(headers).minutes;
  const periods = elapsed(ranges);
  const combined = sum + periods.minutes;
  const grouped = group.test(text);
  if (uncertain || (grouped && timedItems > 1 && combined > scheduled) ||
      (sum && periods.minutes && combined > scheduled && periods.minutes >= scheduled)) {
    return '原稿中的分项时长可能重复或有多种解读，请核对时间安排。';
  }
  if (combined > scheduled) {
    return `排课 ${scheduled} 分钟，分项合计 ${combined} 分钟，超出 ${combined - scheduled} 分钟，请核对。`;
  }
  if (periods.overlap && !grouped) return '训练分项时段重叠，请核对时间安排。';
  const declared = totals.find(n => n !== scheduled) ?? stated;
  if (declared && declared !== scheduled) {
    const diff = declared - scheduled;
    return `排课 ${scheduled} 分钟，原稿标注 ${declared} 分钟，${diff > 0 ? '超出' : '相差'} ${Math.abs(diff)} 分钟，请核对。`;
  }
  // A coach may omit the timing of some exercises. A partial sum alone is
  // insufficient evidence that the session is shorter than scheduled.
  return '';
}

export function mergeNoticeWarnings(rule: string, model: string): string {
  if (!rule) return model;
  const other = model.split(/(?<=[。！？；])/).filter(s => !/(时间|时长|时段|超时|超出|排课|分钟|小时|mins?|\d:\d)/i.test(s));
  return rule + other.join('').trim();
}
