import { html, title, link, box, datetime, time, table, field, options, confirmAction } from './ui.js';

const labels = { SMALL: '精品小团课', LARGE: '大团队训练', PASS: '大团队训练年卡' };
const states = { PENDING: '待确认', CANCELLING: '取消待审核', HELD: '已占用', SETTLED: '已结算' };
const hours = (value) => Number((value / 60).toFixed(2)) + ' 小时';
const choices = [
  ['', '请选择处理方式'],
  ['D', '允许欠课时'],
  ['W', '本次免扣'],
  ['K', '保留原计费']
];
function seatRow(seat, index) {
  const { name, jersey, state, target, available, shortage, unchanged } = seat;
  const old = seat.waived ? '免扣' : labels[seat.source];
  const history =
    seat.previous === 'DEBT'
      ? '上次转课欠 ' + hours(seat.previousDebt)
      : seat.previous === 'KEEP'
        ? '上次保留原计费'
        : seat.previous === 'WAIVE'
          ? '上次转课免扣'
          : '';
  const balance =
    available === null ? '开课年度有效' : available < 0 ? '已欠 ' + hours(-available) : '可用 ' + hours(available);
  return [
    html`<b>${name}</b>
      ${jersey ? '#' + jersey : ''}${history ? html`<small class="entry-note">${history}</small>` : ''}`,
    html`${old}<small class="entry-note"
        >${seat.waived && ['HELD', 'SETTLED'].includes(state) ? '不占课时' : states[state]}</small
      >`,
    html`${labels[target]}<small class="entry-note">${balance}</small>`,
    shortage
      ? html`<b class="conversion-short">缺 ${hours(shortage)}</b>`
      : unchanged
        ? '原计费已匹配'
        : seat.waived
          ? state === 'SETTLED'
            ? '按新课型扣费'
            : '按新课型占用'
          : target === 'PASS'
            ? '年卡覆盖'
            : state === 'SETTLED'
              ? '冲正后重扣'
              : '转移占用',
    shortage
      ? html`<select class="w-select" data-seat="${index}" aria-label="${name}的处理方式" required>
          ${options(choices, '')}
        </select>`
      : '自动处理'
  ];
}

export async function conversion(ctx) {
  const id = ctx.query.get('id'),
    date = ctx.query.get('date');
  const back = link('返回排课管理', 'schedule', { date }, 'wb outline');
  if (!id) return ctx.navigate('schedule', { date });
  const path = '/class-sessions/' + encodeURIComponent(id) + '/conversion';
  const data = await ctx.api(path);
  const { seats, from, to, phase, minutes, last } = data;
  const count = seats.filter((s) => s.shortage).length;
  const phaseLabel = { BEFORE: '未开课', DURING: '上课中', AFTER: '已下课' }[phase];
  const header = html`${title('转换课型', back)}
    <div class="conversion-intro">
      <div>
        <h2>${data.title}</h2>
        <p>
          ${data.startsAt.slice(0, 4)} 年 ${datetime(data.startsAt)}–${time(data.endsAt)} · ${phaseLabel} · 每人
          ${hours(minutes)}
        </p>
      </div>
      <strong>${labels[from]} → ${labels[to]}</strong>
    </div>
    ${
      last
        ? html`<details class="conversion-log">
            <summary>上次转换 · ${datetime(last.createdAt)} · ${labels[last.from]} → ${labels[last.to]}</summary>
            <p>${last.actor === 'web-admin' ? 'Web 俱乐部管理员' : '小程序俱乐部管理员'} · ${last.reason}</p>
            <p>欠课 ${last.debts} 人，免扣 ${last.waived} 人，保留原计费 ${last.kept} 人</p>
          </details>`
        : ''
    }`;
  if (!seats.length)
    return ctx.show(
      html`${header}
        <p>没有需要转换的预约。</p>`
    );
  const root = ctx.show(
    html`${header}
      <form class="conversion">
        ${box(
          '保留全部 ' + seats.length + ' 个名额',
          table(['队员', '原计费', '转入权益', '核对结果', '处理方式'], seats.map(seatRow)),
          html`<span class="conversion-short">${count ? count + ' 人课时不足' : '无需补课时'}</span>`
        )}
        <div class="box form-pad">
          <p>仅转换本次课，时间、课时费用和预约状态不变。已扣课时将先冲正再结算。提交前不会更改数据。</p>
          ${field('转换原因', 'reason', '', { placeholder: '例如，人数不足，合并训练' })}
          <label hidden data-debt><input type="checkbox" name="debt" /><span></span></label>
          <label hidden data-keep><input type="checkbox" name="keep" />已征得对应家长同意，保留原计费。</label>
          <div class="buttons">
            <span class="secondary" aria-live="polite"></span
            ><button class="wb" type="submit" disabled>核对并转换</button>
          </div>
        </div>
      </form>`
  );
  if (!root) return;
  const form = root.querySelector('form'),
    f = form.elements;
  const decisions = seats.map((s) => (s.shortage ? '' : 'T'));
  const debt = form.querySelector('[data-debt]'),
    keep = form.querySelector('[data-keep]');
  function update() {
    const owed = seats.filter((_, i) => decisions[i] === 'D');
    const debtMinutes = owed.reduce((n, s) => n + s.shortage, 0);
    debt.hidden = !owed.length;
    keep.hidden = !decisions.includes('K');
    debt.querySelector('span').textContent =
      '我确认 ' + owed.length + ' 人新增欠课 ' + hours(debtMinutes) + '，后续充值同类课时将自动抵扣。';
    const left = decisions.filter((v) => !v).length;
    form.querySelector('.secondary').textContent = left
      ? '还有 ' + left + ' 人待选择'
      : '欠课 ' +
        owed.length +
        ' 人 · 免扣 ' +
        decisions.filter((v) => v === 'W').length +
        ' 人 · 保留原计费 ' +
        decisions.filter((v) => v === 'K').length +
        ' 人';
    form.querySelector('[type=submit]').disabled =
      !!left || !f.reason.value.trim() || (!debt.hidden && !f.debt.checked) || (!keep.hidden && !f.keep.checked);
    return debtMinutes;
  }
  form.oninput = update;
  form.onchange = (event) => {
    const i = event.target.dataset.seat;
    if (i !== undefined) {
      decisions[Number(i)] = event.target.value;
      f.debt.checked = f.keep.checked = false;
    }
    update();
  };
  update();
  form.onsubmit = (event) => {
    event.preventDefault();
    const amount = update();
    if (form.querySelector('[type=submit]').disabled) return;
    ctx.perform(async () => {
      const summary = form.querySelector('.secondary').textContent;
      if (
        !(await confirmAction(
          '确认转换',
          data.title +
            ' 将转为' +
            labels[to] +
            '，保留 ' +
            seats.length +
            ' 个名额。' +
            summary +
            (amount ? '。新增欠课 ' + hours(amount) + '，同类充值自动抵扣。' : '。')
        ))
      )
        return;
      await ctx.write(
        path,
        'POST',
        {
          revision: data.revision,
          reason: f.reason.value.trim(),
          choices: decisions.join(''),
          confirmDebt: f.debt.checked,
          confirmKeep: f.keep.checked
        },
        true
      );
      if (ctx.active()) {
        ctx.notice('已转为' + labels[to] + '，保留 ' + seats.length + ' 个名额');
        ctx.navigate('schedule', { date });
      }
    });
  };
}
