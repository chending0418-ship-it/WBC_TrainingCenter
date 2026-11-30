import { box, buttons, confirmAction, field, html, link, select, submit, table, title } from './ui.js';

function coachDraft(row) {return {name:row.name.trim(),introduction:(row.introduction || '').trim()};}
export async function coaches(ctx) {
  return coachList(ctx, await ctx.api('/coaches'));
}

function coachList(ctx, rows) {
  const columns=['姓名','教练介绍','状态','操作'];
  const records=rows.map(row=>[row.name,row.introduction || '待补充',row.enabled?'已启用':'已停用',
    html`<div class="coach-row-actions">${link('编辑资料','editCoach',{id:row.id})}
    <button class="txt" type="button" data-toggle="${row.id}">${row.enabled?'停用':'启用'}</button></div>`]);
  const root = ctx.show(html`${title('教练管理', link('＋ 新增教练', 'editCoach', {}, 'wb'))}
    ${box('教练名单', table(columns, records, '还没有教练。'), rows.length > 1 ? html`<button type="button" class="wb outline" data-sort>调整展示顺序</button>` : '')}`);
  if (!root) return;
  root.onclick = event => {
    if (event.target.closest('[data-sort]')) return coachOrder(ctx, rows);
    const button = event.target.closest('button[data-toggle]');
    if (!button) return;
    const row = rows.find(item => item.id === button.dataset.toggle);
    const action = row.enabled ? '停用教练' : '启用教练';
    ctx.perform(async () => {
      const approved = await confirmAction(action, row.name + (row.enabled ?
        '将从家长端的可约教练和班次中隐藏。' : '将恢复可约。'));
      if (!approved || !ctx.active()) return;
      const current = await ctx.api('/coaches/' + encodeURIComponent(row.id), true);
      if (!current) throw Error('未找到这位教练。');
      if (current.enabled === row.enabled) {
        await ctx.write('/coaches/' + encodeURIComponent(row.id), 'PUT', { ...coachDraft(current), enabled: !row.enabled });
      }
      if (ctx.active()) { ctx.notice(row.enabled ? '教练已停用' : '教练已启用'); ctx.refresh(); }
    });
  };
}

function coachOrder(ctx, rows) {
  const draft = rows.slice();
  const expected = rows.map(c => c.id);
  const root = ctx.show(html`${title('调整展示顺序')}<div data-order-list></div>
    ${buttons(html`<button class="wb outline" type="button" data-cancel>取消</button>`,
      html`<button class="wb" type="button" data-save disabled>保存顺序</button>`)}`);
  if (!root) return;
  const save = root.querySelector('[data-save]');
  function draw() {
    const records = draft.map((coach, i) => [i + 1, coach.name, coach.enabled ? '已启用' : '已停用',
      html`<div class="coach-row-actions">
        <button class="txt" type="button" aria-label="上移${coach.name}" data-index="${i}" data-step="-1" ${i === 0 ? 'disabled' : ''}>上移</button>
        <button class="txt" type="button" aria-label="下移${coach.name}" data-index="${i}" data-step="1" ${i === draft.length - 1 ? 'disabled' : ''}>下移</button>
      </div>`]);
    root.querySelector('[data-order-list]').innerHTML = box('教练名单', table(['顺序','姓名','状态','调整顺序'], records)).value;
    save.disabled = draft.every((coach, i) => coach.id === expected[i]);
  }
  draw();
  root.onclick = event => {
    if (event.target.closest('[data-cancel]')) return coachList(ctx, rows);
    if (event.target.closest('[data-save]')) {
      if (!save.disabled) ctx.perform(async () => {
        await ctx.write('/coaches/order', 'PUT', { expected, order: draft.map(c => c.id) });
        if (ctx.active()) { coachList(ctx, draft); ctx.notice('展示顺序已保存'); }
      });
      return;
    }
    const button = event.target.closest('button[data-step]');
    if (!button || button.disabled) return;
    const from = Number(button.dataset.index), step = Number(button.dataset.step), to = from + step;
    [draft[from], draft[to]] = [draft[to], draft[from]];
    draw();
    const next = root.querySelector(`[data-index="${to}"][data-step="${step}"]`);
    (next.disabled ? root.querySelector(`[data-index="${to}"][data-step="${-step}"]`) : next).focus();
  };
}

export async function editCoach(ctx) {
  const id = ctx.query.get('id');
  const row=id ? await ctx.api('/coaches/'+encodeURIComponent(id)) : null;
  if(id&&!row)throw Error('未找到教练');
  const headline = row ? '编辑教练' : '新增教练';
  const root = ctx.show(html`${title(headline, link('返回教练管理', 'coaches'))}<form class="coach-edit-form">
    ${box('教练资料', html`<div class="form-grid form-pad">
      ${field('教练姓名', 'name', row?.name, { maxLength: 40 })}
      <label class="w-field plan-field"><span>教练介绍（选填）</span><textarea name="introduction" rows="4" maxlength="500"
        placeholder="填写教练经历或擅长的训练项目">${row?.introduction}</textarea></label></div>`)}
    ${buttons(link('取消', 'coaches', {}, 'wb outline'), submit('保存教练'))}</form>`);
  if (!root) return;
  const form = root.querySelector('form');
  form.onsubmit = event => {
    event.preventDefault();
    const draft = coachDraft(Object.fromEntries(new FormData(form)));
    ctx.perform(async () => {
      if (row) {
        const latest = await ctx.api('/coaches/' + encodeURIComponent(id), true);
        if (!latest) throw Error('未找到这位教练。');
        const saved = coachDraft(row);
        const updates = Object.entries(draft).filter(([key, value]) => saved[key] !== value);
        if (updates.some(([key, value]) => latest[key] !== saved[key] && latest[key] !== value)) {
          throw Error('教练资料已被更新，请返回教练管理核对后再保存。');
        }
        if (updates.length) await ctx.write('/coaches/' + encodeURIComponent(id), 'PUT', {
          ...coachDraft(latest), ...Object.fromEntries(updates), enabled: latest.enabled
        });
      } else {
        await ctx.write('/coaches', 'POST', draft, true);
      }
      if (ctx.active()) { ctx.notice('教练资料已保存'); ctx.navigate('coaches'); }
    });
  };
}

function courseTypeEditor(ctx, type) {
  const root = ctx.show(html`${title(type ? '编辑课程类型' : '新增课程类型', link('返回课程类型', 'courseTypes'))}<form class="coach-edit-form">
    ${box('类型设置', html`<div class="form-grid form-pad">${field('类型名称', 'name', type?.name, { maxLength: 50 })}
      ${field('每位教练最多带几名学员', 'maxStudents', type?.maxStudents, { type: 'number', min: 1, max: 500 })}</div>`)}
    ${box('取消退还', html`<div class="form-pad"><div class="form-grid">
      ${select('退还方式', 'refund', [['partial', '按比例退还'], ['full', '全额退还']], type?.refundPercent === 100 ? 'full' : 'partial')}
      <label class="w-field"><span>退还比例（%）</span><input type="number" name="refundPercent" min="0" max="99.99"
        step="0.01" value="${type?.refundPercent === 100 ? 0 : type?.refundPercent}" placeholder="不退还填 0" required></label></div>
      <p class="quiet-text">${type ? '保存后，新排课使用新规则。已排课程和预约保留原规则。' : '取消预约时按比例退回课时，精确到整分钟。'}</p></div>`)}
    ${buttons(link('取消', 'courseTypes', {}, 'wb outline'), submit('保存类型'))}</form>`);
  if (!root) return;
  const form = root.querySelector('form');
  const { refund, refundPercent } = form.elements;
  refund.onchange = () => {
    refundPercent.disabled = refund.value === 'full';
    refundPercent.closest('label').hidden = refundPercent.disabled;
  };
  refund.onchange();
  form.onsubmit = event => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(form));
    ctx.perform(async () => {
      await ctx.write(type ? '/course-types/' + type.id : '/course-types', type ? 'PUT' : 'POST', { name: data.name.trim(), maxStudents: Number(data.maxStudents),
        refundPercent: data.refund === 'full' ? 100 : Number(data.refundPercent) }, true);
      if (ctx.active()) { ctx.notice(type ? '课程类型已更新' : '课程类型已新增'); ctx.navigate('courseTypes'); }
    });
  };
}

export async function courseTypes(ctx) {
  if (ctx.query.get('new') === '1') return courseTypeEditor(ctx);
  const types = await ctx.api('/course-types', true);
  const editId = ctx.query.get('edit');
  if (editId) {
    const type = types.find(item => item.id === editId);
    if (!type) throw Error('类型已修改或删除，请返回课程类型列表。');
    return courseTypeEditor(ctx, type);
  }
  const rows = types.map(type => [type.name, type.maxStudents + ' 人',
    type.refundPercent === 100 ? '全额退还' : type.refundPercent === 0 ? '不退还' : '退还 ' + type.refundPercent + '%',
    html`${link('编辑', 'courseTypes', { edit: type.id })} <button type="button" class="txt" data-remove="${type.id}">删除</button>`]);
  const root = ctx.show(html`${title('课程类型', link('＋ 新增课程类型', 'courseTypes', { new: 1 }, 'wb'))}
    ${box('类型列表', table(['类型名称', '每位教练人数上限', '取消退还', '操作'], rows, '暂无课程类型。'))}`);
  if (!root) return;
  for (const button of root.querySelectorAll('[data-remove]')) button.onclick = () => ctx.perform(async () => {
    const type = types.find(item => item.id === button.dataset.remove);
    if (!await confirmAction('删除课程类型', '删除「' + type.name + '」后，新排课无法选择该类型。已排课程和预约保留原规则。')) return;
    await ctx.write('/course-types/' + type.id, 'DELETE', {});
    if (ctx.active()) { ctx.notice('课程类型已删除'); ctx.refresh(); }
  });
}
