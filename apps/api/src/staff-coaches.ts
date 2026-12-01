import sharp from 'sharp';
import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ManagedCoach } from '../../../packages/shared/contracts.js';
import { ApiError } from './booking.ts';
import { audit, transaction } from './database.ts';
import { requiredText } from './input.ts';

const compoundSurnames = new Set('欧阳 司马 上官 诸葛 皇甫 夏侯 司徒 司空 慕容 尉迟 公孙 东方 令狐 宇文 长孙 端木 轩辕 南宫 独孤 闻人 赫连 澹台 公羊 濮阳 闾丘 公冶 宗政 司寇 仲孙 钟离 太史 申屠 公西 颛孙 梁丘 左丘 东郭 呼延 第五 万俟 单于 拓跋 百里'.split(' '));
export function coachSurname(name: string) {
  const prefix = name.trim().slice(0, 2);
  return compoundSurnames.has(prefix) ? prefix : Array.from(name.trim())[0] || '';
}

export async function coachPhoto(image: unknown) {
  if (image === undefined) return undefined;
  try {
    if (typeof image !== 'string' || !image.length || image.length > 500000) throw Error();
    const input = sharp(Buffer.from(image, 'base64'), { limitInputPixels: 32000000 });
    const { format } = await input.metadata();
    if (!['jpeg','png','webp'].includes(format || '')) throw Error();
    const jpeg = await input.rotate().resize(720, 720, { fit: 'inside', withoutEnlargement: true })
      .flatten({background:'#fff'}).jpeg({quality:85}).toBuffer();
    return { jpeg, key: createHash('sha256').update(jpeg).digest('hex') };
  } catch {
    throw new ApiError(400, 'INVALID_IMAGE', '请选择 JPG、PNG 或 WebP 照片');
  }
}
type Photo = Awaited<ReturnType<typeof coachPhoto>>;

export function coachDraft(body: Record<string, unknown>) {
  const { introduction } = body;
  if (introduction !== undefined && (typeof introduction !== 'string' || introduction.length > 500)) {
    throw new ApiError(400, 'VALIDATION_ERROR', '教练介绍最多可填写 500 字');
  }
  return {
    ...(introduction === undefined ? {} : { introduction: introduction.trim() }),
    name: requiredText(body.name, 40)
  };
}

export function listCoaches(db: DatabaseSync, id?: string): ManagedCoach[] {
  const rows = db.prepare(`
    SELECT id, name, introduction,avatar_key AS avatarKey,enabled
    FROM coaches ${id ? 'WHERE id=?' : ''} ORDER BY display_order, name, id
  `).all(...(id ? [id] : [])) as unknown as (Omit<ManagedCoach, 'enabled'> & { enabled: number })[];
  return rows.map(row => ({ ...row, surname:coachSurname(row.name), enabled: row.enabled === 1 }));
}

export function addCoach(db: DatabaseSync, draft: ReturnType<typeof coachDraft>, actor: string, now: string, photo?: Photo): ManagedCoach {
  const id = randomUUID();
  db.prepare(`INSERT INTO coaches (id,name,points_per_slot,points_90,points_120,introduction,display_order,avatar_key,avatar_jpeg)
    SELECT ?,?,1,1,1,?,coalesce(max(display_order),0)+1,?,? FROM coaches`)
    .run(id,draft.name,draft.introduction ?? '',photo?.key ?? null,photo?.jpeg ?? null);
  audit(db, actor, 'COACH_CREATED', id, now);
  return listCoaches(db,id)[0]!;
}

export function reorderCoaches(db: DatabaseSync, body: Record<string, unknown>, actor: string, now: string) {
  const { expected, order } = body;
  if (!Array.isArray(expected) || !Array.isArray(order) || expected.length !== order.length ||
      !expected.every(id => typeof id === 'string') || !order.every(id => typeof id === 'string')) {
    throw new ApiError(400, 'VALIDATION_ERROR', '请提交完整的教练顺序');
  }
  const ids = new Set(expected);
  if (ids.size !== expected.length || new Set(order).size !== order.length || !order.every(id => ids.has(id))) {
    throw new ApiError(400, 'VALIDATION_ERROR', '教练名单有缺失或重复');
  }
  transaction(db, () => {
    const current = db.prepare('SELECT id FROM coaches ORDER BY display_order,name,id').all();
    if (current.length === order.length && current.every((row, i) => row.id === order[i])) return;
    if (current.length !== expected.length || !current.every((row, i) => row.id === expected[i])) {
      throw new ApiError(409, 'COACH_ORDER_CHANGED', '教练名单已更新，请按最新名单重新排序。');
    }
    const move = db.prepare('UPDATE coaches SET display_order=? WHERE id=?');
    order.forEach((id, i) => move.run(i + 1, id));
    audit(db, actor, 'COACH_ORDER_UPDATED', JSON.stringify(order), now);
  });
}

export function updateCoach(db: DatabaseSync, id: string, draft: ReturnType<typeof coachDraft>, enabled: boolean,
  actor: string, now: string, photo?: Photo): void {
  transaction(db, () => {
    const coach = db.prepare('SELECT enabled FROM coaches WHERE id = ?').get(id);
    if (!coach) throw new ApiError(404, 'NOT_FOUND', '未找到该教练');
    if (!enabled && coach.enabled && db.prepare(`
      SELECT 1 FROM bookings b WHERE b.status = 'CONFIRMED' AND b.ends_at > ?
        AND (b.coach_id = ? OR EXISTS (
          SELECT 1 FROM class_extra_coaches a WHERE a.class_id = b.class_id AND a.coach_id = ?
        )) LIMIT 1
    `).get(now, id, id)) {
      throw new ApiError(409, 'COACH_HAS_BOOKINGS', '教练仍有未结束的预约，请先处理预约');
    }
    db.prepare('UPDATE coaches SET name=?, enabled=?, introduction=coalesce(?,introduction), avatar_key=coalesce(?,avatar_key), avatar_jpeg=coalesce(?,avatar_jpeg) WHERE id=?')
      .run(draft.name, Number(enabled), draft.introduction ?? null, photo?.key ?? null, photo?.jpeg ?? null, id);
    audit(db, actor, 'COACH_UPDATED', id, now);
  });
}
