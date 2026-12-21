import type { DatabaseSync } from 'node:sqlite';
import { pinyin } from 'pinyin-pro';
import { ApiError } from './booking.ts';
import { audit, transaction } from './database.ts';
import { wechatIdHintSql } from './player-links.ts';
import { object, requiredText } from './input.ts';

export function accountDirectory(db: DatabaseSync, appId: string) {
  db.function('account_pinyin', { deterministic: true, directOnly: true }, name =>
    typeof name === 'string' ? pinyin(name, { toneType: 'none', separator: '' }).toLowerCase() : null);
  // A WeChat login is sufficient. Even an account with no contact or role profile is listed.
  const accounts = db.prepare(`SELECT a.user_id AS id, coalesce(c.name,pc.name) AS fullName,
    d.nickname, ${wechatIdHintSql} AS wechatIdHint, a.is_parent AS parent, a.is_admin AS admin, a.coach_id AS coachId
    FROM wechat_accounts a
    LEFT JOIN coaches c ON c.id=a.coach_id
    LEFT JOIN parent_display_names d ON d.user_id=a.user_id
    LEFT JOIN parent_contacts pc ON pc.user_id=a.user_id
    WHERE a.app_id=:appId
      AND (:role='all' OR (:role='coach' AND a.coach_id IS NOT NULL)
        OR (:role='parent' AND a.is_parent=1) OR (:role='admin' AND a.is_admin=1))
      AND (:q='' OR instr(lower(d.nickname),lower(:q)) OR instr(lower(coalesce(c.name,pc.name)),lower(:q))
        OR (length(a.open_id)>4 AND substr(a.open_id,-4)=:q)
        OR (:latin<>'' AND instr(account_pinyin(coalesce(c.name,pc.name)),:latin)))
    ORDER BY a.coach_id IS NOT NULL DESC, a.is_admin DESC, a.user_id LIMIT 51 OFFSET :offset`);
  return (q: string, role: unknown = 'all', page?: number) => {
    if (typeof role !== 'string' || !['all','coach','parent','admin'].includes(role))
      throw new ApiError(400, 'VALIDATION_ERROR', '请选择用户角色');
    const latin = /^[a-z]{2,}$/i.test(q) ? q.toLowerCase() : '';
    const results = accounts.all({ appId, role, q, latin, offset: ((page ?? 1) - 1) * 50 });
    const rows = results.slice(0, 50).map(({ fullName, nickname, ...account }) => ({
      ...account, displayName: fullName && nickname && fullName !== nickname ? fullName + '（' + nickname + '）' : fullName || nickname || null
    }));
    // Older builds request a plain array and use parentName for the account label.
    if (!page) return rows.map(({displayName, ...account}) => ({...account, parentName: displayName}));
    return { rows, hasNext: results.length > rows.length };
  };
}

export function saveRoles(db: DatabaseSync, appId: string, id: string, payload: unknown, actor: string, now: string) {
  const { parent, admin, coachId } = object(payload);
  if (typeof parent !== 'boolean' || typeof admin !== 'boolean' || !(coachId === null || typeof coachId === 'string'))
    throw new ApiError(400, 'VALIDATION_ERROR', '请选择角色和对应教练');
  const coach = coachId === null ? null : requiredText(coachId);
  if (!admin && !parent && !coach) throw new ApiError(400, 'VALIDATION_ERROR', '请至少选择一个角色');
  transaction(db, () => {
    const account = db.prepare('SELECT * FROM wechat_accounts WHERE app_id = ? AND user_id = ?').get(appId, id);
    if (!account) throw new ApiError(404, 'NOT_FOUND', '未找到微信账户');
    if (coach && !db.prepare('SELECT 1 FROM coaches WHERE id = ? AND enabled = 1').get(coach))
      throw new ApiError(400, 'VALIDATION_ERROR', '请选择已启用的教练');
    if (coach && db.prepare('SELECT 1 FROM wechat_accounts WHERE app_id = ? AND coach_id = ? AND user_id <> ?').get(appId, coach, id))
      throw new ApiError(409, 'COACH_ALREADY_BOUND', '该教练已绑定其他微信账户');
    if (account.is_parent === Number(parent) && account.is_admin === Number(admin) && account.coach_id === coach) return;
    db.prepare('UPDATE wechat_accounts SET is_parent = ?, is_admin = ?, coach_id = ? WHERE user_id = ?')
      .run(Number(parent), Number(admin), coach, id);
    db.prepare('DELETE FROM wechat_sessions WHERE user_id = ?').run(id);
    if (!parent && !admin) {
      db.prepare("UPDATE wechat_subscription_grants SET invalidated_at = ? WHERE user_id = ? AND role = 'PARENT' AND invalidated_at IS NULL").run(Date.parse(now), id);
      db.prepare("UPDATE notification_outbox SET status = 'SKIPPED', last_error = 'RECIPIENT_CHANGED' WHERE user_id = ? AND role = 'PARENT' AND status = 'PENDING'").run(id);
    }
    audit(db, actor, 'ACCOUNT_ROLES_UPDATED', id, now);
  });
}
