import { bookings } from './reviews.js';
import { annualBadge, box, buttons, coach, confirmAction, datetime, field, hours, html, link, options, phoneTail, select, time, title } from './ui.js';

const pendingKey = 'wbc.web.admin.retry.booking';
const familyLabel = row => row.childName + (row.hours?.annual?' ✓':'') + (row.contact ? ' · ' + phoneTail(row.contact) : '');

export function bookingDay(ctx) {
  return bookings(ctx, true);
}

function forgetPending(key) {
  if (JSON.parse(sessionStorage.getItem(pendingKey))?.payload.requestKey === key) sessionStorage.removeItem(pendingKey);
}

async function sendBooking(ctx, pending) {
  try {
    const item = await ctx.write('/bookings', 'POST', pending.payload);
    forgetPending(pending.payload.requestKey);
    if (ctx.active()) {
      ctx.notice(item.status === 'CONFIRMED' ? '代约成功' : '预约已取消');
      ctx.navigate('bookingDay', { date: pending.date, id: item.id });
    }
  } catch (error) {
    if (error.code && error.code !== 'INTERNAL_ERROR') forgetPending(pending.payload.requestKey);
    if (ctx.active() && sessionStorage.getItem(pendingKey)) {
      ctx.notice(error.message);
      ctx.refresh();
    }
    throw error;
  }
}

export async function newBooking(ctx) {
  const pending = JSON.parse(sessionStorage.getItem(pendingKey));
  if (pending) {
    const root = ctx.show(html`${title('管理员代约', link('查看该周预约', 'bookingDay', { date: pending.date }))}
      ${box('核对代约结果', html`<div class="form-pad"><p>${pending.date} 的代约尚未收到提交结果。</p>
      ${buttons(html`<button class="wb" type="button" data-retry>重试原代约</button>`)}</div>`)}`);
    if (root) root.querySelector('[data-retry]').onclick = () => ctx.perform(async () => {
      try { await sendBooking(ctx, pending); }
      catch (error) {
        if (ctx.active() && !sessionStorage.getItem(pendingKey)) { ctx.notice(error.message); ctx.refresh(); }
      }
    });
    return;
  }
  const { today, lastDate } = await ctx.api('/context');
  const requested = ctx.query.get('date');
  const date = requested >= today && requested <= lastDate ? requested : today;
  const familyForm = html`<div class="form-pad">
    ${field('搜索队员', 'q', '', { type: 'search', required: false, maxLength: 50, placeholder: '队员姓名、联系人或手机号后四位' })}
    ${select('已通过注册的队员', 'family', [], '')}<p class="secondary" data-family-info aria-live="polite"></p></div>`;
  const bookingForm = html`<form class="form-pad"><div class="form-grid">
    ${field('开课日期', 'date', date, { type: 'date', min: today, max: lastDate })}</div>
    ${select('可约课程或时段', 'choice', [], '')}
    ${buttons(html`<button type="submit" class="wb" disabled>核对代约</button>`)}</form>`;
  const root = ctx.show(html`${title('管理员代约', link('返回预约管理', 'bookingDay', { date }))}
    <div class="split finance">${box('选择队员', familyForm)}${box('选择课程', bookingForm)}</div>`);
  if (!root) return;
  const form = root.querySelector('form');
  const controls = form.elements;
  const search = root.querySelector('[name=q]');
  const familySelect = root.querySelector('[name=family]');
  const familyInfo = root.querySelector('[data-family-info]');
  const submit = form.querySelector('[type=submit]');
  let families = [];
  let choices = [];
  let familyVersion = 0;
  let choiceVersion = 0;
  let timer;
  function sync() {
    const family = families.find(row => row.id === familySelect.value);
    familyInfo.innerHTML = family ? html`<b>${family.childName}${annualBadge(family.hours.annual)}</b> ·
      ${family.hours.annual?'大团队训练全年畅用':'大团队训练可约 '+Number((family.hours.large.available/60).toFixed(2))+' 小时'} ·
      精品小团课可约 ${Number((family.hours.small.available/60).toFixed(2))} 小时`.value : '';
    submit.disabled = !family || !choices[controls.choice.value];
  }
  async function loadFamilies(version) {
    const rows = await ctx.api('/parents?status=APPROVED&purpose=booking&q=' + encodeURIComponent(search.value.trim()));
    if (!ctx.active() || version !== familyVersion) return;
    families = rows;
    familySelect.innerHTML = html`${options([['', rows.length ? '请选择队员' : '没有匹配的已注册队员'], ...rows.map(r => [r.id, familyLabel(r)])], '')}`.value;
    sync();
  }
  search.oninput = () => {
    const version = ++familyVersion;
    clearTimeout(timer);
    families = [];
    familySelect.replaceChildren();
    sync();
    timer = setTimeout(() => {
      if (ctx.active()) loadFamilies(version).catch(error => { if (ctx.active() && version === familyVersion) ctx.notice(error.message); });
    }, 180);
  };
  familySelect.onchange = sync;
  async function loadChoices(fresh = false) {
    const version = ++choiceVersion;
    choices = [];
    controls.choice.innerHTML = html`<option>正在读取可约安排…</option>`.value;
    sync();
    const chosenDate = controls.date.value;
    if (!controls.date.checkValidity()) {
      controls.choice.innerHTML = html`<option>${'请选择有效的开课日期'}</option>`.value;
      return;
    }
    {
      const rows = await ctx.api('/classes?date=' + chosenDate, fresh);
      if (!ctx.active() || version !== choiceVersion) return;
      choices = rows.filter(s => s.bookable && s.bookedCount < s.capacity && Date.parse(s.startsAt) > Date.now()).map(s => ({
        label: hours(s) + ' · ' + s.title + ' · ' + coach(s.coachName) + ' · ' + (s.classKind==='SMALL'?'精品小团课':'大团队训练')+' · '+Number((s.points/60).toFixed(2))+' 小时',
        selection: { type: 'GROUP', classSessionId: s.id }
      }));
    }
    const pairs = choices.length ? choices.map((c, i) => [i, c.label]) : [['', '当日暂无可约课程']];
    controls.choice.innerHTML = html`${options(pairs, choices.length ? 0 : '')}`.value;
    sync();
  }
  for (const control of [controls.date]) {
    control.onchange = () => {
      const loading = loadChoices();
      const version = choiceVersion;
      loading.catch(error => {
        if (ctx.active() && version === choiceVersion) { controls.choice.innerHTML = html`<option>暂时无法读取可约安排</option>`.value; ctx.notice(error.message); }
      });
    };
  }
  controls.choice.onchange = sync;
  form.onsubmit = event => {
    event.preventDefault();
    const family = families.find(row => row.id === familySelect.value);
    const choice = choices[controls.choice.value];
    if (!family || !choice) return;
    const selection = { ...choice.selection, userId: family.id };
    ctx.perform(async () => {
      let quote;
      try { quote = await ctx.postQuote('/bookings/quote', selection); }
      catch (error) { if (ctx.active()) await loadChoices(true); throw error; }
      if (!ctx.active()) return;
      const refund = quote.source === 'PASS' ? '家长取消须最晚提前 24 小时申请。' : '家长取消须最晚提前 24 小时申请，' + (quote.refundPoints ? '退回 ' + Number((quote.refundPoints/60).toFixed(2)) + ' 小时。' : '退还 0 小时。');
      const result = await confirmAction('确认代约', familyLabel(family) + ' · ' + quote.title + ' · ' + coach(quote.coachName) + ' · ' +
        datetime(quote.startsAt) + '–' + time(quote.endsAt) + (selection.venue ? ' · ' + selection.venue : '') + '。'+(quote.source==='PASS'?quote.hourYear+' 大团队训练年卡':(quote.source==='SMALL'?'精品小团课':'大团队训练')+'占用 '+Number((quote.points/60).toFixed(2))+' 小时')+'。' + refund);
      if (!result || !ctx.active()) return;
      const pending = { date: controls.date.value, payload: { ...selection, expectedRevision: quote.revision, requestKey: crypto.randomUUID() } };
      sessionStorage.setItem(pendingKey, JSON.stringify(pending));
      try { await sendBooking(ctx, pending); }
      catch (error) { if (ctx.active() && !sessionStorage.getItem(pendingKey)) await loadChoices(true); throw error; }
    });
  };
  await Promise.all([loadFamilies(familyVersion), loadChoices()]);
}
