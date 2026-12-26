import { bindGuardianPicker, guardianLabel, guardianPicker } from './player-links.js';
import { annualBadge, accountUrl, bookingLabels, box, buttons, confirmAction, datetime, details, field, filter, gender,
  html, href, link, maskedPhone, phoneTail, regLabels, select, stamp, submit, table, rosterHeading, title } from './ui.js';

const directoryChoices = [['submitted', '已提交队员资料'], ['missing', '仅登录、未提交资料'],
  ...Object.entries(regLabels).filter(([key]) => key !== 'UNREGISTERED')];
const nameOf = family => family.childName || '未填写队员资料';
const stateOf = family => regLabels[family.registrationStatus || 'UNREGISTERED'];
const h = minutes => Number(((minutes || 0)/60).toFixed(2));
const availableLabel = bucket => (bucket.available<0?'欠 ':'')+h(Math.abs(bucket.available))+' 小时';
const sourceLabel = {PASS:'大团队训练年卡',LARGE:'大团队训练',SMALL:'精品小团课'};
const kindLabel = {OPEN:'开通年卡',CREDIT:'购买课时',ADJUST:'调整课时',REVERSE:'撤销',HOLD:'预约占用',RELEASE:'释放占用',USE:'训练结算',CANCEL:'取消扣时'};
function balances(person) {
  const a=person.hours || person;
  return html`<div class="form-pad">${table(['权益','可预约','已用','已占用','剩余'],[
    ...(a.annual?[[a.year+' 大团队训练年卡','全年畅用',h(a.passUsed)+' 小时','—','—']]:[]),
    ...[['大团队训练课时包',a.large],['精品小团课',a.small]].map(([label,b])=>[label,availableLabel(b),...[b.used,b.held,b.remaining].map(n=>h(n)+' 小时')])])}</div>`;
}

function directoryParams(ctx) {
  return Object.fromEntries(['filter','q','sort','page'].map(key => [key,ctx.query.get(key)]));
}

export async function people(ctx) {
  const initial = directoryChoices.find(([value]) => value === ctx.query.get('filter'))?.[0] ?? directoryChoices[0][0];
  const root = ctx.show(html`${rosterHeading('people')}
    <form class="tool-row" role="search"><label class="web-search"><i aria-hidden="true"></i>
    <input name="q" type="search" maxlength="50" aria-label="搜索队员" value="${ctx.query.get('q') || ''}" placeholder="队员姓名或背号"></label>
    ${filter('档案筛选', 'status', directoryChoices, initial)}</form><div id="family-list" aria-live="polite"></div>`);
  if (!root) return;
  const form = root.querySelector('form');
  const result = root.querySelector('#family-list');
  let sort = ['jersey-asc','jersey-desc'].includes(ctx.query.get('sort')) ? ctx.query.get('sort') : '';
  let page = Number(ctx.query.get('page')) || 1;
  if (!Number.isInteger(page) || page < 1 || page > 1_000_000) page = 1;
  let revision = 0;
  let timer;
  async function search() {
    const request = ++revision;
    const selected = form.status.value;
    const missing = selected === 'missing';
    form.q.closest('label').hidden = missing;
    form.q.disabled = missing;
    if (missing) form.q.value = '';
    const query = new URLSearchParams(new FormData(form));
    if (!missing) query.set('q', form.q.value.trim());
    if (selected === 'submitted' || missing) {
      query.delete('status');
      query.set('profile', selected);
    }
    query.set('page', String(page));
    if (!missing && sort) query.set('sort', sort);
    let data;
    try { data = await ctx.api('/parents?' + query.toString()); }
    catch (error) { if (ctx.active() && request === revision) throw error; return; }
    const { rows, hasNext } = data;
    if (!ctx.active() || request !== revision) return;
    const params = { filter: selected, q: form.q.value.trim(), sort: missing ? '' : sort, page: page > 1 ? page : '' };
    history.replaceState(null, '', href('people', params));
    const contents = rows.map(family => [
      html`<b>${missing ? '未提交队员资料' : nameOf(family)}${annualBadge(family.hours?.annual)}</b>`, ...(missing ? [] : [family.jerseyNumber || '—']), family.child ? (family.child.birthMonth || '—') + ' · ' + gender(family.child.gender) : '—',
      phoneTail(family.contact), stamp(stateOf(family)), family.hours.annual && family.hours.large.available>=0?'全年畅用':availableLabel(family.hours.large), availableLabel(family.hours.small),
      family.child ? html`<div class="coach-row-actions">
        ${family.registrationStatus === 'RETURNED' ? link('查看课时','finance',{id:family.id,...params}) : html`
          ${link('编辑资料', 'person', { id: family.id, ...params })}
          ${link('队员课时', 'finance', { id: family.id, ...params })}`}</div>` : '—'
    ]);
    const count = page === 1 && !hasNext ? '共 ' + rows.length + (missing ? ' 个账户' : ' 名')
      : '第 ' + page + ' 页 · 本页 ' + rows.length + (missing ? ' 个账户' : ' 名');
    const asc = sort === 'jersey-asc';
    const jerseyHeader = html`<button type="button" class="jersey-sort" data-sort
      title="${asc ? '按背号从大到小排序' : '按背号从小到大排序'}">背号 <span aria-hidden="true">${asc ? '↑' : sort ? '↓' : '↕'}</span></button>`;
    const focus = result.contains(document.activeElement) && document.activeElement.closest('button')?.dataset;
    result.innerHTML = box(missing ? '未提交资料的账户' : '队员名单', html`
      ${table([missing ? '账户' : '队员', ...(missing ? [] : [jerseyHeader]), '出生年月 · 性别', '联系人 · 尾号', '注册状态', '大团队训练可约', '精品小团课可约', ''], contents, missing ? '未找到符合条件的账户' : '未找到符合条件的队员')}
      ${page > 1 || hasNext ? html`<nav class="directory-pages" aria-label="名单翻页">
        <button type="button" class="wb outline" data-page="${page - 1}" ${page === 1 ? 'disabled' : ''}>上一页</button>
        <button type="button" class="wb outline" data-page="${page + 1}" ${hasNext ? '' : 'disabled'}>下一页</button>
      </nav>` : ''}`, html`<span class="secondary">${count}</span>`).value;
    const header = result.querySelector('[data-sort]');
    header?.closest('th').setAttribute('aria-sort', asc ? 'ascending' : sort ? 'descending' : 'none');
    if (focus && 'sort' in focus) header?.focus();
    if (focus && 'page' in focus) result.querySelector('.directory-pages button:not(:disabled)')?.focus();
  }
  function run() {
    clearTimeout(timer);
    search().catch(e => ctx.notice(e.message));
  }
  result.onclick = event => {
    const button = event.target.closest('button');
    if (!button) return;
    if (button.hasAttribute('data-sort')) {
      sort = sort === 'jersey-asc' ? 'jersey-desc' : 'jersey-asc';
      page = 1;
    } else if (button.dataset.page) page = Number(button.dataset.page);
    else return;
    run();
  };
  function update() {
    page = 1;
    ++revision;
    clearTimeout(timer);
    timer = setTimeout(() => { if (ctx.active()) search().catch(e => ctx.notice(e.message)); }, 160);
  }
  form.onsubmit = event => { event.preventDefault(); update(); };
  form.q.oninput = form.status.onchange = update;
  await search();
}

function loadFamily(ctx, id) {
  return ctx.api('/parents/' + encodeURIComponent(id));
}

function guardianTable(guardians) {
  const rows = guardians.map((row,i) => [guardianLabel(row), html`<button type="button" class="txt" data-remove="${i}">解除关联</button>`]);
  return table(['关联家长','操作'], rows,'暂无已关联家长');
}

export async function person(ctx) {
  const id = ctx.query.get('id');
  if (!id) return ctx.navigate('people');
  const [family, guardians] = await Promise.all([loadFamily(ctx,id),
    ctx.api('/player-links?status=APPROVED&playerId=' + encodeURIComponent(id))]);
  if (family.registrationStatus === 'RETURNED') return ctx.navigate('finance',{ id, ...directoryParams(ctx) });
  const profile = details([
    ['联系人', family.contact ? family.contact.name + ' · ' + maskedPhone(family.contact.phone) : '—'], ['注册状态', stamp(stateOf(family))]]);
  const root = ctx.show(html`${title(nameOf(family) + ' · 编辑资料', link('返回队员名单', 'people', directoryParams(ctx)))}
    <div class="split equal">${box('队员资料', html`${profile}${family.child ? html`<form id="profile" class="form-pad">
      ${field('队员姓名','childName',family.child.name,{maxLength:40})}
      ${field('出生年月','birthMonth',family.child.birthMonth || '',{type:'month',required:!!family.child.birthMonth,min:'1900-01',max:new Date(Date.now()+28800000).toISOString().slice(0,7)})}
      ${select('性别','gender',[...(!family.child.gender?[['','未填写']]:[]),['MALE','男'],['FEMALE','女']],family.child.gender || '')}
      ${field('球衣号码（选填）','number', family.jerseyNumber || '', { required: false, maxLength: 4 })}${buttons(submit('保存队员资料'))}</form>` : ''}`)}
    ${box('关联家长', html`${guardianTable(guardians)}
      ${family.registrationStatus === 'APPROVED' ? html`<form class="form-pad" id="guardian">${guardianPicker}${buttons(submit('添加关联家长'))}</form>` :
        html`<p class="form-pad">队员审核通过后可添加关联家长。</p>`}`)}
    </div>${box('课时账户',html`${balances(family)}${family.child ? buttons(link('队员课时','finance',{id,...directoryParams(ctx)},'wb outline')) : ''}`)}
    <details class="box recent-bookings"><summary>近期预约</summary><div aria-live="polite"></div></details>`);
  if (!root) return;
  const recent = root.querySelector('.recent-bookings');
  let loaded = false;
  recent.ontoggle = async () => {
    if (!recent.open || loaded || !family.child) return;
    loaded = true;
    try {
      const bookings = await ctx.api(accountUrl(id) + '/bookings?limit=12');
      if (ctx.active()) recent.querySelector('div').innerHTML = table(['开课时间','课程','教练','小时','状态'],bookings.map(b =>
        [datetime(b.startsAt),b.title,b.coachName,h(b.points),stamp(b.cancelRequestId?'取消待审核':bookingLabels[b.status])]), '暂无预约').value;
    } catch (error) { loaded = false; if (ctx.active()) ctx.notice(error.message); }
  };
  const editor = root.querySelector('#profile');
  if (editor) editor.onsubmit = event => {
    event.preventDefault();
    ctx.perform(async () => {
      const previous = { ...family.child, jerseyNumber: family.jerseyNumber };
      const child = { name: editor.childName.value.trim(), birthMonth: editor.birthMonth.value || null,
        gender: editor.gender.value || null, jerseyNumber: editor.number.value.trim() };
      if (!child.name) throw Error('请填写队员姓名');
      if (!/^\d{0,4}$/.test(child.jerseyNumber)) throw Error('背号可填 1 至 4 位数字，或留空');
      if (child.name===previous.name && child.birthMonth===previous.birthMonth && child.gender===previous.gender &&
          child.jerseyNumber===(previous.jerseyNumber || '')) return ctx.notice('队员资料没有变化');
      const saved = await ctx.write('/parents/' + encodeURIComponent(id) + '/profile','PUT',{ previous,child });
      if (!ctx.active()) return;
      family.child = { name:saved.name,birthMonth:saved.birthMonth,gender:saved.gender };
      family.childName = editor.childName.value = saved.name;
      family.jerseyNumber = saved.jerseyNumber;
      root.querySelector('h1').textContent = saved.name + ' · 编辑资料';
      ctx.notice('队员资料已保存');
    });
  };
  const grant = root.querySelector('#guardian');
  const redrawGuardians = async () => {
    const updated = await ctx.api('/player-links?status=APPROVED&playerId=' + encodeURIComponent(id));
    if (!ctx.active()) return;
    guardians.splice(0, guardians.length, ...updated);
    const tableNode = root.querySelector('.split .box:nth-child(2) .table-wrap');
    tableNode.outerHTML = guardianTable(guardians).value;
  };
  let selectedGuardian;
  const resetGuardian = grant && bindGuardianPicker(ctx,grant,row => { selectedGuardian = row; });
  if (grant) grant.onsubmit = e => {
    e.preventDefault();
    ctx.perform(async () => {
      if (!selectedGuardian) throw Error('请先搜索并选择一位家长');
      if (!await confirmAction('添加关联家长', guardianLabel(selectedGuardian) + ' 将可为 ' + nameOf(family) + ' 预约课程。') || !ctx.active()) return;
      await ctx.write('/player-links','POST',{ playerId: id,parentId: selectedGuardian.id });
      resetGuardian(); await redrawGuardians(); ctx.notice('家长关联已保存');
    });
  };
  root.addEventListener('click', e => {
    const button = e.target.closest('button[data-remove]');
    if (!button) return;
    const row = guardians[Number(button.dataset.remove)];
    ctx.perform(async () => {
      if (!await confirmAction('解除关联', '解除 ' + guardianLabel(row) + ' 与' + nameOf(family) + '的关联？') || !ctx.active()) return;
      await ctx.write('/player-links','PUT',{ playerId: id,parentId: row.parentId,revision: row.revision,status: 'REMOVED' });
      await redrawGuardians(); ctx.notice('家长关联已解除');
    });
  });
}

const operations = [
  ['PASS', '开通大团队训练年卡'], ['LARGE', '充值大团队训练课时'], ['SMALL', '充值精品小团课课时'],
  ['ADJUST_LARGE', '调整大团队训练课时'], ['ADJUST_SMALL', '调整精品小团课课时']
];
function hourPack(label, term, bucket) {
  const d = bucket.breakdown;
  return html`<div class="hour-pack"><div class="pack-title"><b>${label}</b><small>${term}</small></div>
    ${d ? html`<small class="entry-note">购入 ${h(d.purchased)} 小时${d.added ? '，手动增加 '+h(d.added)+' 小时' : ''}</small>` : ''}
    ${d?.deducted ? html`<small class="entry-note">已用含课程扣费 ${h(d.charged)} 小时、手动扣减 ${h(d.deducted)} 小时</small>` : ''}
    ${bucket.available < 0 ? html`<small class="entry-note conversion-short">同类课时充值后自动抵扣</small>` : ''}
    <div class="pack-metrics">${[bucket.available<0 ? ['欠课时',-bucket.available] : ['可预约',bucket.available],['预约占用',bucket.held],['已用',bucket.used]].map(([title,n]) =>
      html`<div><small>${title}</small><b>${h(n)} <small>小时</small></b></div>`)}</div>
    <small>剩余 ${h(bucket.remaining)} 小时，含预约占用</small></div>`;
}

export async function finance(ctx) {
  const id = ctx.query.get('id');
  const params = directoryParams(ctx);
  if (!id) return ctx.navigate('people',params);
  const todayYear = Number(new Date(Date.now() + 28800000).toISOString().slice(0,4));
  const year = Number(ctx.query.get('year')) || todayYear;
  const path = accountUrl(id), before = ctx.query.get('before');
  const account = await ctx.api(path+'?year='+year+(before?'&before='+encodeURIComponent(before):''));
  const requested = ctx.query.get('mode');
  const mode = requested === 'adjust' ? 'ADJUST_LARGE' : requested;
  const readOnly = account.registrationStatus === 'RETURNED';
  const operation = !readOnly && operations.find(([op]) => op === mode);
  const home = {id,year,...params};
  const identity = html`<div class="account-line member-strip"><small>当前队员</small><b>${account.childName}${annualBadge(account.currentAnnual)}</b>
    ${account.jerseyNumber ? stamp('#'+account.jerseyNumber) : ''}${readOnly ? stamp('已退回 · 仅可查看') : ''}</div>`;
  const yearField = html`<label class="finance-year">年卡年度 <input type="number" id="year" min="2000" max="2100" value="${year}"></label>`;
  const bindYear = root => {
    const input = root.querySelector('#year');
    if (input) input.onchange = () => {
      if (input.checkValidity() && input.value && Number(input.value) !== year)
        ctx.navigate('finance',{...home,year:input.value, mode});
    };
  };
  async function save(body) {
    await ctx.write(path+'/ledger','POST',body,true);
    if (!ctx.active()) return;
    ctx.notice('课时已保存');
    if (operation) ctx.navigate('finance',home);
    else ctx.refresh();
  }
  if (!operation) {
    const entries = account.entries.map(e => [datetime(e.createdAt),html`${kindLabel[e.kind]}<small class="entry-note">${e.reason}</small>`,
      sourceLabel[e.source]+' · '+(e.kind==='OPEN'?'全年畅用':(e.delta>0?'+':'')+h(e.delta||e.minutes)+' 小时'),
      !readOnly && ['CREDIT','OPEN','ADJUST'].includes(e.kind)&&!e.reversedBy?html`<button class="txt" data-undo="${e.id}">撤销</button>`:e.reversedBy?'已撤销':'—']);
    const passCard = account.annual ? html`<div class="hour-pack pass-pack"><b>${year} 大团队训练年卡</b><div class="pack-title"><strong>${year>todayYear?'待生效':year<todayYear?'已到期':'全年畅用'}</strong>
      <span>本年已用 ${h(account.passUsed)} 小时</span></div><small>${year} 年 1 月 1 日至 12 月 31 日</small></div>` : '';
    const large = !account.annual || account.large.remaining || account.large.held || account.large.used
      ? hourPack('大团队训练课时包','用完为止',account.large) : '';
    const actions = readOnly ? '' : buttons(link('开通年卡','finance',{...home,mode:'PASS'},'wb outline'),
      link('充值 / 调整','finance',{...home,mode:'LARGE'},'wb'));
    const root = ctx.show(html`${title('队员课时',link('返回队员名单','people',params))}${identity}<div class="split equal hour-layout">
      ${box('队员权益',html`<div class="fund-stack">${passCard}${large}${hourPack('精品小团课课时','用完为止',account.small)}${actions}</div>`,yearField)}
      <div>${box('最近流水',
      table(['日期','事项','权益 / 变动',''],entries,'暂无课时记录'),
      buttons(before?link('最近流水','finance',home):'',account.next?link('更早流水','finance',{...home,before:account.next}):''))}</div></div>`);
    if (!root) return;
    bindYear(root);
    root.addEventListener('click',e=>{
      const b=e.target.closest('[data-undo]');
      if (!b) return;
      ctx.perform(async()=>{
        const res=await confirmAction('撤销课时记录',account.childName+' · 流水 #'+b.dataset.undo,'撤销原因');
        if(res && ctx.active())await save({kind:'REVERSE',original:Number(b.dataset.undo),reason:res.reason});
      });
    });
    return;
  }
  const [op,label] = operation;
  const adjusting = op.startsWith('ADJUST'), source = op.replace('ADJUST_','');
  const small = source === 'SMALL', pass = source === 'PASS';
  const kind = adjusting ? 'ADJUST' : pass ? 'OPEN' : 'CREDIT';
  const action = adjusting ? '确认调整' : pass ? '确认开通' : '确认充值';
  const root = ctx.show(html`${title(label,link('返回队员课时','finance',home))}${identity}
    <div class="split equal hour-layout">${box('办理信息',html`<form class="form-pad">
    ${select('办理项目','operation',operations,op)}
    ${pass ? yearField : field(adjusting?'调整小时数（扣减填负数）':'充值小时数','amount','',{type:'number',placeholder:'例如 1.5'})}
    <p class="quiet-text">${!pass?'课时跨年有效，用完为止。':year+' 年 1 月 1 日至 12 月 31 日'}</p>
    ${adjusting?html`<div id="training" hidden>${select('关联训练（选填）','trainingId',[['','不关联训练']],'')}<button type="button" class="txt" data-search>查询历史训练</button></div>`:''}
    ${field('备注','reason','',{maxLength:100})}${buttons(submit(action))}</form>`)}
    ${box('办理后',html`<div class="form-pad">${details([['办理队员',account.childName+(account.jerseyNumber?'　#'+account.jerseyNumber:'')],
      ['办理后',html`<b id="projected"></b>`],['生效时间',pass?year+' 年':'入账后']])}</div>`)}</div>`);
  if (!root) return;
  bindYear(root);
  const form = root.querySelector('form'), f = form.elements;
  f.operation.onchange = () => ctx.navigate('finance',{...home,mode:f.operation.value});
  function update() {
    if (adjusting) root.querySelector('#training').hidden = !(Number(f.amount.value)<0);
    const before = (small?account.small:account.large).available;
    const amount = Math.round(Number(f.amount?.value||0)*60), after = before + amount;
    const offset = before<0 && amount>0 ? '抵扣 '+h(Math.min(-before,amount))+' 小时，' : '';
    root.querySelector('#projected').textContent = pass ? year+' 年大团队训练全年畅用' :
      (small?'精品小团课':'大团队训练')+' · '+offset+(after<0?'仍欠 ':'可约 ')+h(Math.abs(after))+' 小时';
  }
  if (f.amount) { f.amount.step='any'; f.amount.oninput=f.amount.onchange=update; }
  update();
  let cursor='';
  const search = root.querySelector('[data-search]');
  if (search) search.onclick = async () => {
    search.disabled = true;
    try {
      const data = await ctx.api('/past-training?view=choices'+(cursor?'&after='+encodeURIComponent(cursor):''));
      for(const row of data.rows) f.trainingId.add(new Option(datetime(row.startsAt)+' · '+row.title,row.id));
      cursor=data.next; search.hidden=!cursor;
    } catch (err) { ctx.notice(err.message); } finally { search.disabled=false; }
  };
  form.onsubmit=e=>{
    e.preventDefault();
    const amount=Number(f.amount?.value||0), minutes=Math.round(amount*60);
    ctx.perform(async()=>{
      if (!f.reason.value.trim()) throw Error('请填写备注。');
      if(!pass&&(!minutes||!Number.isSafeInteger(minutes)||Math.abs(amount*60-minutes)>0.00001||Math.abs(minutes)>600000||(!adjusting&&minutes<0)))
        throw Error('请输入有效的小时数，最小单位为一分钟。');
      if(await confirmAction(action,account.childName+' · '+(pass?year+' 年 · ':'')+label+(pass?'':' '+amount+' 小时')) && ctx.active())
        await save({source,kind,year,minutes,reason:f.reason.value.trim(),trainingId:adjusting&&minutes<0?f.trainingId.value:undefined});
    });
  };
}
