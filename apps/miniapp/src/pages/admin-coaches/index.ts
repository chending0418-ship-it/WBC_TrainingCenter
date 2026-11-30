import type { ManagedCoach } from '../../../../../packages/shared/contracts.js';
import { errorMessage } from '../../lib/client';
import { allowPage, readVersion } from '../../lib/session';
import { confirmAction, staffApi, staffWrite } from '../../lib/staff';

type CoachEditor = {id:string;name:string;introduction:string;enabled:boolean};

Page({
  data: {
    authorized: false, loading: true, busy: false, error: '', saveError: '', coaches: [] as ManagedCoach[],editor:null as CoachEditor|null
  },
  coachVersion:0,
  onShow() {
    const authorized = allowPage('ADMIN');
    this.setData({ authorized });
    if (authorized && (!this.coachVersion || this.coachVersion !== readVersion('/api/admin/coaches'))) void this.load();
  },
  async load() {
    this.setData({ loading: !this.coachVersion, error: '' });
    try {
      const coaches=await staffApi<ManagedCoach[]>('/coaches');
      this.coachVersion=readVersion('/api/admin/coaches');
      this.setData({coaches});
    } catch (error) {
      this.setData({ error: errorMessage(error) });
    } finally {
      this.setData({ loading: false });
    }
  },
  edit(event: WechatMiniprogram.TouchEvent) {
    const coach = this.data.coaches.find(row => row.id === event.currentTarget.dataset.id);
    this.setData({saveError:'',editor:{id:coach?.id||'',name:coach?.name||'',introduction:coach?.introduction||'',enabled:coach?.enabled??true}});
    wx.pageScrollTo({ scrollTop: 0, duration: 0 });
  },
  close() {
    if (!this.data.busy) this.setData({ editor: null, saveError: '' });
  },
  change(event: WechatMiniprogram.Input) {
    this.setData({ ['editor.' + event.currentTarget.dataset.field]: event.detail.value, saveError: '' });
  },
  async save() {
    const editor = this.data.editor;
    if (!editor || this.data.busy) return;
    const name = editor.name.trim();
    if (!name) return this.setData({ saveError: '请填写教练姓名。' });
    this.setData({ busy: true, saveError: '' });
    try {
      const coach = {name,introduction:editor.introduction.trim()};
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
