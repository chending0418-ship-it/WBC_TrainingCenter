import { box, buttons, confirmAction, field, html, link, submit, table, title } from './ui.js';

function coachIdentity(row) {
  return html`<span class="coach-id">${row.avatarKey && row.enabled
    ? html`<img class="coach-thumb" loading="lazy" alt="" src="/wbctraining/admin/coach-avatars/${row.avatarKey}">`
    : html`<span class="coach-thumb surname" data-coach="${row.id}">${row.surname}</span>`}<span>${row.name}</span></span>`;
}
// Stopped coaches' photos are only available to signed-in administrators.
async function showPrivatePhotos(ctx, root, rows) {
  for (const row of rows.filter(c => !c.enabled && c.avatarKey)) {
    const cell = root.querySelector('[data-coach="'+CSS.escape(row.id)+'"]');
    if (!cell) continue;
    try {
      const {image} = await ctx.api('/coaches/'+encodeURIComponent(row.id)+'/photo/'+row.avatarKey);
      if (!ctx.active() || !cell.isConnected) continue;
      const photo = document.createElement('img');
      photo.className='coach-thumb'; photo.alt=''; photo.src=image;
      cell.replaceWith(photo);
    } catch { /* The surname remains visible if a photo cannot load. */ }
  }
}

function coachDraft(row) {return {name:row.name.trim(),introduction:(row.introduction || '').trim()};}
export async function coaches(ctx) {
  return coachList(ctx, await ctx.api('/coaches'));
}

function coachList(ctx, rows) {
  const columns=['姓名','教练介绍','状态','操作'];
  const records=rows.map(row=>[coachIdentity(row),row.introduction || '待补充',row.enabled?'已启用':'已停用',
    html`<div class="coach-row-actions">${link('编辑资料','editCoach',{id:row.id})}
    <button class="txt" type="button" data-toggle="${row.id}">${row.enabled?'停用':'启用'}</button></div>`]);
  const root = ctx.show(html`${title('教练管理', link('＋ 新增教练', 'editCoach', {}, 'wb'))}
    ${box('教练名单', table(columns, records, '还没有教练。'), rows.length > 1 ? html`<button type="button" class="wb outline" data-sort>调整展示顺序</button>` : '')}`);
  if (!root) return;
  void showPrivatePhotos(ctx,root,rows);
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
    const records = draft.map((coach, i) => [i + 1, coachIdentity(coach), coach.enabled ? '已启用' : '已停用',
      html`<div class="coach-row-actions">
        <button class="txt" type="button" aria-label="上移${coach.name}" data-index="${i}" data-step="-1" ${i === 0 ? 'disabled' : ''}>上移</button>
        <button class="txt" type="button" aria-label="下移${coach.name}" data-index="${i}" data-step="1" ${i === draft.length - 1 ? 'disabled' : ''}>下移</button>
      </div>`]);
    root.querySelector('[data-order-list]').innerHTML = box('教练名单', table(['顺序','姓名','状态','调整顺序'], records)).value;
    void showPrivatePhotos(ctx,root,draft);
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

async function readPhoto(file) {
  if (!file?.size) return undefined;
  const bitmap = await createImageBitmap(file);
  try {
    const ratio = Math.min(1, 720 / Math.max(bitmap.width,bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1,Math.round(bitmap.width*ratio));
    canvas.height = Math.max(1,Math.round(bitmap.height*ratio));
    const context = canvas.getContext('2d');
    context.fillStyle = '#fff';
    context.fillRect(0,0,canvas.width,canvas.height);
    context.drawImage(bitmap,0,0,canvas.width,canvas.height);
    return canvas.toDataURL('image/jpeg',0.8).split(',')[1];
  } finally { bitmap.close(); }
}

export async function editCoach(ctx) {
  const id = ctx.query.get('id');
  const row=id ? await ctx.api('/coaches/'+encodeURIComponent(id)) : null;
  if(id&&!row)throw Error('未找到教练');
  const headline = row ? '编辑教练' : '新增教练';
  const root = ctx.show(html`${title(headline, link('返回教练管理', 'coaches'))}<form class="coach-edit-form">
    ${box('教练资料', html`<div class="form-grid form-pad">
      ${row ? coachIdentity(row) : ''}
      <label class="w-field"><span>教练照片</span><input type="file" name="photo" accept="image/jpeg,image/png,image/webp"></label>
      ${field('教练姓名', 'name', row?.name, { maxLength: 40 })}
      <label class="w-field plan-field"><span>教练介绍（选填）</span><textarea name="introduction" rows="4" maxlength="500"
        placeholder="填写教练经历或擅长的训练项目">${row?.introduction}</textarea></label></div>`)}
    ${buttons(link('取消', 'coaches', {}, 'wb outline'), submit('保存教练'))}</form>`);
  if (!root) return;
  if (row) void showPrivatePhotos(ctx,root,[row]);
  const form = root.querySelector('form');
  form.onsubmit = event => {
    event.preventDefault();
    const draft = coachDraft(Object.fromEntries(new FormData(form)));
    ctx.perform(async () => {
      const image = await readPhoto(form.elements.photo.files[0]);
      if (row) {
        const latest = await ctx.api('/coaches/' + encodeURIComponent(id), true);
        if (!latest) throw Error('未找到这位教练。');
        const saved = coachDraft(row);
        const updates = Object.entries(draft).filter(([key, value]) => saved[key] !== value);
        if (updates.some(([key, value]) => latest[key] !== saved[key] && latest[key] !== value)) {
          throw Error('教练资料已被更新，请返回教练管理核对后再保存。');
        }
        if (image && latest.avatarKey !== row.avatarKey) throw Error('教练照片已更新，请重新打开资料');
        if (image || updates.length) await ctx.write('/coaches/' + encodeURIComponent(id), 'PUT', {
          ...coachDraft(latest), ...Object.fromEntries(updates), image, enabled: latest.enabled
        });
      } else {
        await ctx.write('/coaches', 'POST', {...draft,image}, true);
      }
      if (ctx.active()) { ctx.notice('教练资料已保存'); ctx.navigate('coaches'); }
    });
  };
}
