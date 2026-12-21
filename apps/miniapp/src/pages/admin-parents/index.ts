import type { ManagedParent } from '../../../../../packages/shared/contracts.js';
import { errorMessage } from '../../lib/client';
import { allowPage, readVersion } from '../../lib/session';
import { staffApi } from '../../lib/staff';

const filters = [
  { param: 'profile=submitted', label: '已提交队员资料' }, { param: 'profile=missing', label: '仅登录、未提交资料' },
  { param: 'status=APPROVED', label: '已通过' }, { param: 'status=PENDING', label: '待审核' }, { param: 'status=RETURNED', label: '已退回' }
];

function pathFor(query: string, index: number, page: number) {
  return '/parents?' + filters[index].param + '&page=' + page + (query ? '&q=' + encodeURIComponent(query) : '');
}

Page({
  shownVersion: 0,
  requestNumber: 0,
  data: { authorized: false, filters, filterIndex: 0, query: '', loading: true, error: '', searched: '', page: 1, hasNext: false, parents: [] as ManagedParent[] },
  onShow() {
    const authorized = allowPage('ADMIN');
    this.setData({ authorized });
    const version = readVersion('/api/admin' + pathFor(this.data.searched, this.data.filterIndex, this.data.page));
    if (authorized && (!version || version !== this.shownVersion)) void this.load(this.data.searched, this.data.page);
  },
  onUnload() { this.requestNumber++; },
  changeQuery(event: WechatMiniprogram.Input) {
    this.setData({ query: event.detail.value });
  },
  changeFilter(event: WechatMiniprogram.PickerChange) {
    const filterIndex = Number(event.detail.value);
    if (!filters[filterIndex] || filterIndex === this.data.filterIndex) return;
    this.setData({ filterIndex, query: filterIndex === 1 ? '' : this.data.query });
    void this.load(this.data.query.trim());
  },
  search() {
    if (this.data.loading) return;
    return this.load(this.data.query.trim());
  },
  turnPage(event: WechatMiniprogram.TouchEvent) {
    if (this.data.loading) return;
    const page = this.data.page + Number(event.currentTarget.dataset.step);
    if (page > 0 && (page < this.data.page || this.data.hasNext)) {
      wx.pageScrollTo({scrollTop: 0,duration: 0});
      void this.load(this.data.searched, page);
    }
  },
  async load(query: string, page = 1) {
    if (!this.data.authorized) return;
    const request = ++this.requestNumber;
    const path = pathFor(query, this.data.filterIndex, page);
    this.setData({ loading: true, searched: query, page, error: '' });
    try {
      const {rows, hasNext} = await staffApi<{ rows: ManagedParent[]; hasNext: boolean }>(path);
      if (request !== this.requestNumber) return;
      this.shownVersion = readVersion('/api/admin' + path);
      this.setData({ parents: rows, hasNext });
    } catch (error) {
      if (request === this.requestNumber) this.setData({ error: errorMessage(error) });
    } finally {
      if (request === this.requestNumber) this.setData({ loading: false });
    }
  }
});
