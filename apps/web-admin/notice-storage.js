// Each schedule view owns its cache. Keep in-flight downloads with the blobs.
const stores = new WeakMap();
const layers = new WeakMap();
const layoutQuery = '?layout=2';

function cacheFor(ctx) {
  if (!stores.has(ctx)) stores.set(ctx, new Map());
  return stores.get(ctx);
}

function remember(cache, key, value) {
  cache.set(key, value);
  if (cache.size > 12) cache.delete(cache.keys().next().value);
}

export async function storedLayer(ctx, lessons) {
  if (!ctx || !lessons.every(item => item.saved && item.revision)) return null;
  const key = lessons.map(item => item.revision).join('.');
  const cache = cacheFor(ctx);
  if (!cache.has(key)) {
    const request = ctx.download('/training-notices/layers/' + key + layoutQuery).then(blob => {
      if (blob.size) return blob;
      // The two individual sessions may not have been combined before.
      cache.delete(key);
      return null;
    }).catch(error => {
      cache.delete(key);
      throw error;
    });
    remember(cache, key, request);
  }
  return cache.get(key);
}

export function trackLayer(canvas, encode) {
  layers.set(canvas, encode);
}

export function png(canvas) {
  return new Promise((resolve, reject) => canvas.toBlob(blob => {
    if (blob) resolve(blob);
    else reject(new Error('图片导出失败，请重试。'));
  }, 'image/png'));
}

function base64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(',')[1]);
    reader.onerror = () => reject(new Error('图片保存失败，请重试。'));
    reader.readAsDataURL(blob);
  });
}

export async function saveNotice(ctx, drafts, canvas) {
  const lessons = drafts.map(({ row, items, revision }) => {
    const { id, title, trainingPlan, startsAt, endsAt, venue, coachName } = row;
    return { id, title, trainingPlan, startsAt, endsAt, venue, coachName, revision: revision || '', items };
  });
  const encode = layers.get(canvas);
  const layer = encode && await png(encode());
  // Even on repeat downloads, verify the current class and editing revision.
  const [result, blob] = await Promise.all([
    ctx.postQuote('/training-notices/save' + layoutQuery, { lessons, layer: layer ? await base64(layer) : undefined }),
    png(canvas)
  ]);
  if (layer) remember(cacheFor(ctx), result.revisions.join('.'), layer);
  layers.delete(canvas);
  return { revisions: result.revisions, blob };
}
