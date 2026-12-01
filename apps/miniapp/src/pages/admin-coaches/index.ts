import { chooseCoachPhoto, coachIdentity } from '../../lib/coach-avatar';
import type { ManagedCoach } from '../../../../../packages/shared/contracts.js';
import { errorMessage, RequestError } from '../../lib/client';
import { allowPage, readVersion } from '../../lib/session';
import { confirmAction, staffApi, staffWrite } from '../../lib/staff';

type CoachRow = ManagedCoach & {photo:string};
type CoachEditor = {id:string;name:string;introduction:string;enabled:boolean; preview:string; image?:string};

Page({
  data: {
    authorized: false, loading: true, busy: false, error: '', saveError: '', sorting: false, orderChanged: false, draft: [] as CoachRow[], coaches: [] as CoachRow[],editor:null as CoachEditor|null
  },
  coachVersion:0,
  onShow() {
    const authorized = allowPage('ADMIN');
    this.setData({ authorized });
    if (authorized && !this.data.sorting && (!this.coachVersion || this.coachVersion !== readVersion('/api/admin/coaches'))) void this.load();
  },
  async load() {
    this.setData({ loading: !this.coachVersion, error: '' });
    try {
      const rows=await staffApi<ManagedCoach[]>('/coaches');
      const coaches=await Promise.all(rows.map(async coach => {
        let photo=coachIdentity('',coach.avatarKey).avatarUrl;
        if (photo && !coach.enabled) {
          photo=(await staffApi<{image:string}>('/coaches/'+coach.id+'/photo/'+coach.avatarKey)).image;
        }
        return {...coach,photo};
      }));
      this.coachVersion=readVersion('/api/admin/coaches');
      this.setData({coaches});
    } catch (error) {
      this.setData({ error: errorMessage(error) });
    } finally {
      this.setData({ loading: false });
    }
  },
  beginSort() {
    if (this.data.busy || this.data.coaches.length < 2) return;
    this.setData({ sorting: true, orderChanged: false, draft: this.data.coaches.slice(), saveError: '' });
  },
  cancelSort() {
    if (!this.data.busy) this.setData({ sorting: false, draft: [], saveError: '' });
  },
  move(event: WechatMiniprogram.TouchEvent) {
    if (this.data.busy || !this.data.sorting) return;
    const { index, step } = event.currentTarget.dataset;
    const from = Number(index), to = from + Number(step);
    const draft = this.data.draft.slice();
    if (to < 0 || to >= draft.length) return;
    [draft[from], draft[to]] = [draft[to], draft[from]];
    this.setData({ draft, orderChanged: draft.some((c, i) => c.id !== this.data.coaches[i].id) });
  },
  async saveOrder() {
    if (this.data.busy || !this.data.orderChanged || !this.data.sorting) return;
    this.setData({ busy: true, saveError: '' });
    try {
      await staffApi('/coaches/order', 'PUT', {
        expected: this.data.coaches.map(c => c.id), order: this.data.draft.map(c => c.id)
      });
      this.setData({ sorting: false, coaches: this.data.draft, draft: [] });
      wx.showToast({ title: '展示顺序已保存', icon: 'none' });
    } catch (error) {
      this.setData({ saveError: errorMessage(error) });
      if (error instanceof RequestError && error.code === 'COACH_ORDER_CHANGED') {
        this.setData({ sorting: false, draft: [] });
        await this.load();
      }
    } finally {
      this.setData({ busy: false });
    }
  },
  edit(event: WechatMiniprogram.TouchEvent) {
    const coach = this.data.coaches.find(row => row.id === event.currentTarget.dataset.id);
    this.setData({saveError:'',editor:{id:coach?.id||'',name:coach?.name||'',introduction:coach?.introduction||'',preview:coach?.photo || '',enabled:coach?.enabled??true}});
    wx.pageScrollTo({ scrollTop: 0, duration: 0 });
  },
  close() {
    if (!this.data.busy) this.setData({ editor: null, saveError: '' });
  },
  change(event: WechatMiniprogram.Input) {
    this.setData({ ['editor.' + event.currentTarget.dataset.field]: event.detail.value, saveError: '' });
  },
  async choosePhoto() {
    if (this.data.busy || !this.data.editor) return;
    this.setData({ busy:true });
    try {
      const { image, preview } = await chooseCoachPhoto();
      this.setData({ 'editor.preview':preview, 'editor.image':image, saveError:'' });
    } catch (error) {
      if (!String((error as {errMsg?:string}).errMsg).includes('cancel')) this.setData({saveError:errorMessage(error)});
    } finally { this.setData({busy:false}); }
  },
  async save() {
    const editor = this.data.editor;
    if (!editor || this.data.busy) return;
    const name = editor.name.trim();
    if (!name) return this.setData({ saveError: '请填写教练姓名。' });
    this.setData({ busy: true, saveError: '' });
    try {
      const coach = {name,image:editor.image,introduction:editor.introduction.trim()};
      if (editor.id) {
        await staffApi('/coaches/' + editor.id, 'PUT', { ...coach, enabled: editor.enabled });
      } else {
        await staffWrite('/coaches', coach);
      }
      this.setData({ editor: null });
      await this.load();
      wx.showToast({ title: '教练资料已保存', icon: 'none' });
    } catch (error) {
      this.setData({ saveError: errorMessage(error) });
    } finally {
      this.setData({ busy: false });
    }
  },
  async toggle(event: WechatMiniprogram.TouchEvent) {
    const coach = this.data.coaches.find(row => row.id === event.currentTarget.dataset.id);
    if (!coach || this.data.busy) return;
    const label = coach.enabled ? '停用教练' : '启用教练';
    this.setData({ busy: true, saveError: '' });
    try {
      if (!await confirmAction(label + '？', coach.name + (coach.enabled ? '将从家长端的可约教练和班次中隐藏。' : '将恢复可约。'), label)) return;
      await staffApi('/coaches/' + coach.id, 'PUT', {
        name:coach.name, introduction:coach.introduction, enabled:!coach.enabled
      });
      await this.load();
    } catch (error) {
      this.setData({ saveError: errorMessage(error) });
    } finally {
      this.setData({ busy: false });
    }
  }
});
