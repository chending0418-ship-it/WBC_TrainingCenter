import { publicRead, publicReadVersion, invalidatePublicRead } from '../../lib/public-read';
import { errorMessage } from '../../lib/request';
import {coachIdentity} from '../../lib/coach-avatar';
const path = '/api/public/coaches';
type Profile = { id: string; name: string; introduction: string; surname:string; avatarKey?:string; photo?:string };
Page({
  data: { coaches: [] as Profile[], profile: null as Profile | null, loading: true, error: '' },
  id: '',
  renderedVersion: 0,
  onLoad(options) {
    this.id = options.id || '';
  },
  onShow() {
    if (!this.renderedVersion || this.renderedVersion !== publicReadVersion(path)) void this.load();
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
      const coaches = (await publicRead<Profile[]>(path)).map(c => ({...c, photo:coachIdentity(c.name,c.avatarKey).avatarUrl}));
      this.renderedVersion = publicReadVersion(path);
      const profile = coaches.find((c) => c.id === this.id) || null;
      this.setData({ coaches, profile, error: this.id && !profile ? '该教练当前未开放介绍。' : '' });
    } catch (e) {
      this.setData({ error: errorMessage(e) });
    } finally {
      this.setData({ loading: false });
    }
  }
});
