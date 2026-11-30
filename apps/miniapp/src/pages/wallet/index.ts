import type { HourAccount } from '../../../../../packages/shared/contracts.js';
import { api, errorMessage } from '../../lib/client';
import { datetime } from '../../lib/display';
import { allowPage, invalidateRead, readVersion } from '../../lib/session';

const yearNow = Number(new Date(Date.now()+8*3600000).toISOString().slice(0,4));
const path = '/api/me/account?limit=25';
function entries(page: HourAccount) { return page.entries.map(e=>({...e,date:datetime(e.createdAt)})); }

Page({
  data: {
    name: '', loaded: false, todayYear:yearNow,year: yearNow, summary:null as HourAccount|null, rows: [] as ReturnType<typeof entries>,
    next: null as number | null, loadingMore: false, error: ''
  },
  playerId: '', renderedVersion: 0, sequence: 0,
  onLoad(options) {
    this.playerId = options.id || '';
    if (!this.playerId) {
      this.setData({ error: '请返回「我的账户」选择队员。' });
      return;
    }
    let name = options.name || '';
    try { name = decodeURIComponent(name); } catch { /* The runtime may already have decoded a literal percent sign. */ }
    this.setData({ name });
  },
  selectYear(e: WechatMiniprogram.PickerChange) { if(Number(e.detail.value)===this.data.year)return; this.setData({year:Number(e.detail.value),loaded:false,loadingMore:false,rows:[],next:null}); void this.refresh(); },
  onShow() {
    if (allowPage('PARENT') && this.playerId && (!this.renderedVersion || this.renderedVersion !== readVersion(path+'&year='+this.data.year,this.playerId))) void this.refresh();
  },
  onUnload() { this.sequence++; },
  async onPullDownRefresh() {
    try { invalidateRead(path+'&year='+this.data.year,this.playerId); await this.refresh(); } finally { wx.stopPullDownRefresh(); }
  },
  async refresh() {
    if (!this.playerId) return;
    const seq = ++this.sequence;
    try {
      const page = await api<HourAccount>(path + '&year=' + this.data.year,'GET',undefined,this.playerId);
      if (seq !== this.sequence) return;
      this.renderedVersion = readVersion(path+'&year='+this.data.year,this.playerId);
      this.setData({ loaded: true, error: '', summary:page,
        rows: entries(page), next: page.next ?? null });
    } catch (error) { if (seq === this.sequence) this.setData({ loaded: false, error: errorMessage(error) }); }
  },
  async loadMore() {
    if (!this.data.next || this.data.loadingMore) return;
    const seq = this.sequence;
    this.setData({ loadingMore: true });
    try {
      const page = await api<HourAccount>(path + '&year=' + this.data.year + '&before=' + this.data.next,'GET',undefined,this.playerId);
      if (seq === this.sequence) this.setData({ rows: this.data.rows.concat(entries(page)), next: page.next ?? null });
    } catch (error) { wx.showToast({ title: errorMessage(error),icon: 'none' }); }
    finally { if(seq===this.sequence)this.setData({ loadingMore: false }); }
  }
});
