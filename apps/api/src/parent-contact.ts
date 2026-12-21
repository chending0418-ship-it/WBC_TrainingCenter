import type { DatabaseSync } from 'node:sqlite';
import type { ManagedParent, ParentContact } from '../../../packages/shared/contracts.js';
import { ApiError } from './booking.ts';
import { transaction } from './database.ts';
import { object, requiredText } from './input.ts';

export function readContact(db: DatabaseSync, userId: string): ParentContact | null {
  return (db.prepare('SELECT name, phone FROM parent_contacts WHERE user_id = ?').get(userId) as ParentContact | undefined) ?? null;
}

export function contactInput(input: unknown): ParentContact {
  const body = object(input);
  const name = requiredText(body.name, 40);
  const phone = requiredText(body.phone, 24);
  if (!/^\+?\d[\d ()-]*\d$/.test(phone) || phone.replace(/\D/g, '').length < 7 || phone.replace(/\D/g, '').length > 15) {
    throw new ApiError(400, 'VALIDATION_ERROR', '请填写有效的联系电话');
  }
  return { name, phone };
}

export function saveContact(db: DatabaseSync, userId: string, input: unknown): ParentContact {
  const { name, phone } = contactInput(input);
  db.prepare(`
    INSERT INTO parent_contacts (user_id, name, phone) VALUES (?, ?, ?)
    ON CONFLICT (user_id) DO UPDATE SET name = excluded.name, phone = excluded.phone
  `).run(userId, name, phone);
  return { name, phone };
}

export function parentProfile(db: DatabaseSync, id: string) {
  const nickname = db.prepare('SELECT nickname FROM parent_display_names WHERE user_id=?').get(id)?.nickname ?? '';
  return { contact: readContact(db,id), nickname };
}
export function saveParentProfile(db: DatabaseSync, id: string, input: unknown) {
  const body = object(input);
  const nickname = body.nickname === '' ? '' : requiredText(body.nickname,40);
  return transaction(db, () => {
    if (body.contact === null) db.prepare('DELETE FROM parent_contacts WHERE user_id=?').run(id);
    else saveContact(db,id,body.contact);
    if (nickname) db.prepare(`INSERT INTO parent_display_names VALUES (?,?) ON CONFLICT(user_id)
      DO UPDATE SET nickname=excluded.nickname`).run(id,nickname);
    else db.prepare('DELETE FROM parent_display_names WHERE user_id=?').run(id);
    return parentProfile(db,id);
  });
}

// A returned application stays readable. Only its family can resubmit it for review.
export function requireWritablePlayer(db: DatabaseSync, id: string) {
  const profile = db.prepare(`SELECT r.status FROM active_players p
    LEFT JOIN registrations r ON r.player_id=p.id WHERE p.id=?`).get(id);
  if (!profile)
    throw new ApiError(404, 'NOT_FOUND', '未找到队员档案');
  if (profile.status === 'RETURNED')
    throw new ApiError(409, 'PLAYER_RETURNED', '队员注册已退回，当前档案仅可查看');
}

export function searchParents(db: DatabaseSync, query: string, status: unknown, profile: unknown,
  { id, sort, page, booking }: { id?: string; sort?: unknown; page?: number; booking?: boolean } = {}): ManagedParent[] {
  const filter = status === undefined || status === '' ? '' : requiredText(status, 20);
  if (filter && !['APPROVED', 'PENDING', 'RETURNED', 'UNREGISTERED'].includes(filter)) {
    throw new ApiError(400, 'VALIDATION_ERROR', '请选择有效的注册状态');
  }
  if (profile !== undefined && profile !== 'submitted' && profile !== 'missing') {
    throw new ApiError(400, 'VALIDATION_ERROR', '请选择有效的队员资料范围');
  }
  const profileCondition = profile === 'submitted' ? 'AND c.player_id IS NOT NULL'
    : profile === 'missing' ? 'AND c.player_id IS NULL' : '';
  // The admin booking picker also finds a family by contact. Directory searches never do.
  const byContact = booking && filter === 'APPROVED';
  const statusCondition = filter ? "coalesce(r.status,'UNREGISTERED') = ?" :
    id ? '1' : "r.status IS NOT 'RETURNED'";
  if (sort !== undefined && sort !== 'jersey-asc' && sort !== 'jersey-desc')
    throw new ApiError(400, 'VALIDATION_ERROR', '请选择有效的背号排序方式');
  const order = sort ? `NULLIF(c.jersey_number,'') IS NULL,
    CAST(NULLIF(c.jersey_number,'') AS INTEGER) ${sort === 'jersey-desc' ? 'DESC' : 'ASC'}, c.name, u.id`
    : "u.id = 'parent' DESC, u.id";
  const rows = db.prepare(`
    SELECT u.id, c.name AS childName, c.jersey_number AS jerseyNumber, c.birth_month AS birthMonth, c.gender, p.name AS contactName, p.phone, r.status AS registrationStatus
    FROM (SELECT id,legacy_parent_id FROM active_players UNION ALL
      SELECT id,id FROM users WHERE NOT EXISTS (SELECT 1 FROM players WHERE legacy_parent_id=users.id)
        AND NOT EXISTS (SELECT 1 FROM parent_players WHERE parent_id=users.id AND status<>'REMOVED')
    ) u LEFT JOIN children c ON c.player_id = u.id
    LEFT JOIN parent_contacts p ON p.user_id = CASE WHEN c.player_id IS NULL THEN u.legacy_parent_id ELSE
      (SELECT parent_id FROM parent_players WHERE player_id=u.id AND (status='APPROVED' OR (kind='CREATE' AND status<>'REMOVED'))
       ORDER BY status='APPROVED' DESC,kind,parent_id LIMIT 1) END
    LEFT JOIN registrations r ON r.player_id = u.id
    WHERE ${id ? 'u.id=? AND' : ''} ${statusCondition} ${profileCondition}
      AND (c.player_id IS NOT NULL OR NOT EXISTS (
        SELECT 1 FROM wechat_accounts a WHERE a.user_id=u.legacy_parent_id AND a.coach_id IS NOT NULL AND a.is_parent=0))
      AND (? = '' OR instr(lower(c.name), lower(?)) > 0 OR c.jersey_number = ?
        ${byContact ? 'OR instr(lower(p.name), lower(?)) > 0 OR instr(p.phone, ?) > 0' : ''})
    ORDER BY ${order} LIMIT ? OFFSET ?
  `).all(...(id ? [id] : []), ...(filter ? [filter] : []), query, query, query,
    ...(byContact ? [query,query] : []), page ? 51 : 50, ((page ?? 1) - 1) * 50) as unknown as
    (Omit<ManagedParent, 'contact' | 'child'> & { contactName: string | null; phone: string | null;
      birthMonth: NonNullable<ManagedParent['child']>['birthMonth']; gender: NonNullable<ManagedParent['child']>['gender'] })[];
  return rows.map(({ contactName, phone, birthMonth, gender, ...account }) => ({
    ...account, contact: contactName && phone ? { name: contactName, phone } : null,
    child: account.childName ? { name: account.childName, birthMonth, gender } : null
  }));
}
