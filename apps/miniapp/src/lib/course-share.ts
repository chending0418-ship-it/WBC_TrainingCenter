export function shareKey(query: { key?: string; scene?: string }) {
  try {
    const key = query.key || decodeURIComponent(query.scene || '');
    return /^[A-Za-z0-9_-]{32}$/.test(key) ? key : '';
  } catch { return ''; }
}

export function coursePath(key: string) {
  return '/pages/shared-class/index?key=' + key;
}
