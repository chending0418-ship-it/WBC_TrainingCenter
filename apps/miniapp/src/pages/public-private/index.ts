import { publicRead, invalidatePublicRead } from '../../lib/public-read';
import { errorMessage } from '../../lib/request';
const path = '/api/public/coaches';
type Profile = { id: string; name: string; introduction: string };
Page({
  data: { coaches: [] as Profile[], profile: null as Profile | null, loading: true, error: '' },
  id: '',
  onLoad(options) {
    this.id = options.id || '';
    void this.load();
  },
  async onPullDownRefresh() {
    try {
      invalidatePublicRead(path);
      await this.load();
    } finally {
      wx.stopPullDownRefresh();
    }
  },
  async load() {
    try {
      const coaches = await publicRead<Profile[]>(path);
      const profile = coaches.find((c) => c.id === this.id) || null;
      this.setData({ coaches, profile, error: this.id && !profile ? '该教练当前未开放介绍。' : '' });
    } catch (e) {
      this.setData({ error: errorMessage(e) });
    } finally {
      this.setData({ loading: false });
    }
  }
});
