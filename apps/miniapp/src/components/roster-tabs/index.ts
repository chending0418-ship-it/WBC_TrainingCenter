import { staffApi } from '../../lib/staff';

Component({
  properties: { active: String, pending: Number },
  data: { count: 0, tabs: [
    { page: 'parents', label: '队员档案' },
    { page: 'registrations', label: '注册审核' },
    { page: 'links', label: '家长关联' }
  ] },
  lifetimes: { attached() { this.refresh(); } },
  pageLifetimes: { show() { this.refresh(); } },
  methods: {
    refresh() {
      if (this.data.active === 'registrations') return;
      staffApi<{ applications: { total: number } }>('/overview?queue=1')
        .then(queue => this.setData({ count: queue.applications.total }))
        .catch(() => this.setData({ count: 0 }));
    }
  }
});
