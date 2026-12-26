import { html, title, box, buttons, field, mondayOfWeek, options, select, submit, table, confirmAction } from './ui.js';

const categories = [['players', '队员档案'], ['bookings', '预约历史'], ['deductions', '课时扣减明细']];
export async function exportsPage(ctx) {
  const { today } = await ctx.api('/context');
  const from = ctx.query.get('from') || mondayOfWeek(today);
  const to = ctx.query.get('to') || today;
  const queried = ctx.query.has('from') && ctx.query.has('to');
  const offset = Number(ctx.query.get('offset') || 0);
  const range = new URLSearchParams({ from, to });
  const report = queried ? await ctx.api('/exports/schedule?format=preview&' + range + '&offset=' + offset) : null;
  const root = ctx.show(html`${title('数据导出')}${box('导出业务记录', html`<form class="form-pad">
    ${select('数据类别', 'category', categories, 'players')}${select('文件格式', 'format', [['csv', 'CSV'], ['pdf', 'PDF']], 'csv')}
    ${submit('下载文件')}</form>`)}
    ${box('按日期查询排课', html`<form class="form-pad tool-row" id="schedule-query">
      ${field('开始日期','from',from,{type:'date'})}${field('结束日期','to',to,{type:'date'})}${submit('查询排课')}</form>
      ${report ? html`<div class="form-pad"><p>${from} 至 ${to}</p>
        ${table(report.headers, report.rows, '所选日期内暂无排课')}
        <div class="buttons">
          ${offset ? html`<button class="wb outline" data-offset="${offset - 20}">上一页</button>` : ''}
          ${report.hasNext ? html`<button class="wb outline" data-offset="${offset + 20}">下一页</button>` : ''}
          <button class="wb outline" data-format="csv">导出 CSV</button><button class="wb outline" data-format="pdf">导出 PDF</button>
        </div></div>` : ''}`)}`);
  if (!root) return;
  const filterForm = root.querySelector('#schedule-query');
  filterForm.to.min = filterForm.from.value;
  filterForm.from.oninput = () => { filterForm.to.min = filterForm.from.value; };
  filterForm.onsubmit = event => {
    event.preventDefault();
    if (queried && !offset && from === filterForm.from.value && to === filterForm.to.value) ctx.refresh();
    else ctx.navigate('exportsPage', { from: filterForm.from.value, to: filterForm.to.value });
  };
  for (const button of root.querySelectorAll('[data-offset]')) button.onclick = () =>
    ctx.navigate('exportsPage', { from, to, offset: button.dataset.offset });
  for (const button of root.querySelectorAll('[data-format]')) button.onclick = () => {
    const format = button.dataset.format;
    download('/exports/schedule?format=' + format + '&' + range, '排课明细_' + from + '_' + to + '.' + format);
  };
  const form = root.querySelector('form');
  form.onsubmit = event => {
    event.preventDefault();
    download('/exports/' + form.category.value + '?format=' + form.format.value,
      form.category.selectedOptions[0].text + '.' + form.format.value);
  };
  function download(url, filename) {
    ctx.perform(async () => {
      const blob = await ctx.download(url);
      if (!ctx.active()) return;
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = filename;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    });
  }
}

export async function roles(ctx) {
  const q = ctx.query.get('q') || '';
  const choices = [['all', '全部用户'], ['coach', '教练'], ['parent', '队员家长'], ['admin', '俱乐部管理员']];
  const role = choices.find(([id]) => id === ctx.query.get('role'))?.[0] || 'parent';
  const number = Number(ctx.query.get('page'));
  const page = Number.isInteger(number) && number > 0 && number <= 1_000_000 ? number : 1;
  const { rows: accounts, hasNext } = await ctx.api('/account-roles?role=' + role + '&page=' + page + '&q=' + encodeURIComponent(q));
  const selected = accounts.find(a => a.id === ctx.query.get('id'));
  const coaches = selected ? await ctx.api('/coaches') : [];
  const editor = selected && box('编辑角色', html`<form class="form-pad" id="roles">
    <p>${selected.displayName || '未填写称呼'} · ${selected.wechatIdHint || '微信账户'}</p>
    <label><input name="parent" type="checkbox" ${selected.parent ? 'checked' : ''}>队员家长</label>
    <label><input name="admin" type="checkbox" ${selected.admin ? 'checked' : ''}>俱乐部管理员（可切换全部角色）</label>
    ${select('本人教练档案', 'coach', [['', '未绑定'], ...coaches.filter(c => c.enabled || c.id === selected.coachId).map(c => [c.id, c.name])], selected.coachId)}
    ${buttons(submit('保存角色'))}</form>`);
  const rows = accounts.map(a => [a.displayName || '未填写称呼', a.wechatIdHint || '—',
    [a.parent && '队员家长', a.coachId && '教练', a.admin && '俱乐部管理员'].filter(Boolean).join('、'),
    html`<button class="txt" data-id="${a.id}">编辑角色</button>`]);
  const count = (page > 1 || hasNext ? '第 ' + page + ' 页 · 本页 ' : '共 ') + accounts.length + ' 个账户';
  const list = html`${table(['用户称呼', '识别尾号', '角色', '操作'], rows, '未找到微信账户')}
    ${page > 1 || hasNext ? html`<nav class="directory-pages" aria-label="用户翻页">
      <button class="wb outline" data-page="${page - 1}" ${page === 1 ? 'disabled' : ''}>上一页</button>
      <button class="wb outline" data-page="${page + 1}" ${hasNext ? '' : 'disabled'}>下一页</button>
    </nav>` : ''}`;
  const root = ctx.show(html`${title('家长')}<form role="search" class="tool-row user-toolbar">
    <label class="web-search"><input type="search" name="q" value="${q}" placeholder="姓名、昵称或尾号" aria-label="搜索用户" maxlength="50"></label>
    <select class="w-select" name="userRole" aria-label="用户角色">${options(choices,role)}</select>${submit('搜索')}</form>
    ${editor || ''}${box('微信账户', list, html`<span class="secondary">${count}</span>`)}`);
  if (!root) return;
  const search = root.querySelector('[role=search]');
  const apply = () => ctx.navigate('roles', { q: search.q.value.trim(), role: search.userRole.value });
  search.onsubmit = e => { e.preventDefault(); apply(); };
  search.userRole.onchange = apply;
  for (const button of root.querySelectorAll('[data-page]')) button.onclick = () => ctx.navigate('roles', { q, role, page: button.dataset.page });
  for (const button of root.querySelectorAll('[data-id]')) button.onclick = () => ctx.navigate('roles', { q, role, page, id: button.dataset.id });
  const form = root.querySelector('#roles');
  if (form) form.onsubmit = e => {
    e.preventDefault();
    ctx.perform(async () => {
      if (!await confirmAction('保存角色', '更新后该账户需重新登录。') || !ctx.active()) return;
      await ctx.write('/account-roles/' + encodeURIComponent(selected.id), 'PUT', {
        parent: form.parent.checked, admin: form.admin.checked, coachId: form.coach.value || null
      });
      ctx.notice('角色已保存'); ctx.navigate('roles', { q, role, page });
    });
  };
}
