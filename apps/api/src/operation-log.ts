import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { transaction } from './database.ts';

type Origin = { requestId?: string; actor: string; session?: string; error?: string };
const origins = new AsyncLocalStorage<Origin>();
export function identify(actor: string, session?: string) {
  const current = origins.getStore();
  if (current) { current.actor = actor; current.session = session; }
}
export function asSystem<T>(name: string, work: () => T): T {
  return origins.run({ actor: 'system:' + name }, work);
}
export function auditError(code: string) {
  const current = origins.getStore();
  if (current) current.error = code;
}

// Only stable keys and operational fields. Never copy request bodies, contact details,
// OpenIDs, passwords, bearer tokens, free-form profiles, avatar blobs or exports.
const fields: Record<string, [string, string]> = {
  users: ['id',''], players: ['id','created_by'], children: ['player_id',''],
  parent_contacts: ['user_id',''], parent_display_names: ['user_id',''],
  parent_players: ['parent_id player_id','kind status revision'],
  registrations: ['player_id','status revision submitted_by'],
  coaches: ['id','enabled display_order avatar_key'],
  wechat_accounts: ['user_id','is_parent is_admin coach_id'],
  wechat_sessions: ['user_id','active_role'],
  announcements: ['id','published revision'], announcement_reads: ['announcement_id parent_id','revision'],
  course_types: ['id','status max_students refund_basis_points'],
  coach_availability: ['coach_id weekday start_minute','end_minute'],
  coach_exceptions: ['coach_id starts_at','ends_at'],
  class_sessions: ['id','coach_id class_kind capacity starts_at ends_at points status deleted_at course_type_id'],
  class_templates: ['id','coach_id class_kind points capacity duration enabled'],
  template_occurrences: ['template_id starts_at','class_id manual_override'],
  class_extra_coaches: ['class_id coach_id','position'], template_extra_coaches: ['template_id coach_id','position'],
  bookings: ['id','player_id booked_by class_id coach_id starts_at ends_at points refund_points status approval_pending hour_source hour_year hour_settled cancel_request_id last_denied_cancel_id'],
  annual_passes: ['player_id year',''], hour_entries: ['id','player_id source year kind delta minutes booking_id original training_id'],
  ledger: ['id','player_id booking_id source delta reversal_of'], audit_logs: ['id','action'],
  notification_outbox: ['id','user_id kind status attempts'], wechat_subscription_grants: ['id','user_id role invalidated_at claimed_delivery']
};
const json = (side: string, names: string[]) =>
  'json_object(' + names.map(name => "'" + name + "'," + side + '.' + name).join(',') + ')';

export function configureOperationLog(db: DatabaseSync) {
  db.exec('PRAGMA recursive_triggers=ON');
  if (Number(db.prepare('PRAGMA user_version').get()?.user_version) < 26) transaction(db, () => {
    if (Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 26) return;
    db.exec(`
      CREATE TABLE operation_events(id INTEGER PRIMARY KEY,request_id TEXT NOT NULL,phase TEXT NOT NULL,
        method TEXT NOT NULL,route TEXT NOT NULL,scope TEXT NOT NULL,actor TEXT NOT NULL,session_ref TEXT,status INTEGER,error_code TEXT,
        created_at TEXT NOT NULL, UNIQUE(request_id,phase)) STRICT;
      CREATE TABLE business_changes(id INTEGER PRIMARY KEY,table_name TEXT NOT NULL,verb TEXT NOT NULL,
        entity_key TEXT NOT NULL,previous TEXT,current TEXT,recorded_at TEXT NOT NULL) STRICT;
      CREATE INDEX changes_by_entity ON business_changes(table_name,entity_key,id);
      CREATE TABLE change_origins(change_id INTEGER PRIMARY KEY REFERENCES business_changes(id),
        request_id TEXT,actor TEXT NOT NULL,session_ref TEXT) STRICT;
      CREATE INDEX changes_by_request ON change_origins(request_id) WHERE request_id IS NOT NULL;
    `);
    for (const [table,[key,values]] of Object.entries(fields)) {
      const keys = key.split(' '), columns = [...keys, ...values.split(' ').filter(Boolean)];
      for (const verb of ['INSERT','UPDATE','DELETE']) {
        const before = verb === 'INSERT' ? 'NULL' : json('OLD', columns);
        const after = verb === 'DELETE' ? 'NULL' : json('NEW', columns);
        db.exec(`CREATE TRIGGER trace_${table}_${verb} AFTER ${verb} ON ${table} BEGIN
          INSERT INTO business_changes(table_name,verb,entity_key,previous,current,recorded_at)
          VALUES ('${table}','${verb}',${json(verb === 'DELETE' ? 'OLD' : 'NEW',keys)},${before},${after},
            strftime('%Y-%m-%dT%H:%M:%fZ','now')); END;`);
      }
    }
    for (const table of ['hour_entries','ledger','audit_logs','operation_events','business_changes','change_origins']) {
      for (const verb of ['UPDATE','DELETE']) db.exec(`CREATE TRIGGER immutable_${table}_${verb} BEFORE ${verb} ON ${table}
        BEGIN SELECT RAISE(ABORT,'Append-only record'); END;`);
    }
    db.exec(`CREATE VIEW hour_trace AS
      SELECT e.*,b.class_id,b.starts_at,b.ends_at,
        coalesce(e.operator,CASE WHEN e.kind='HOLD' THEN b.booked_by
          WHEN e.kind='USE' AND e.created_at=b.ends_at AND b.hour_settled=1 THEN 'system:settle'
          WHEN e.kind='RELEASE' AND e.created_at=b.starts_at AND b.hour_settled=1 AND b.approval_pending=1 THEN 'system:expire' END) AS trace_actor,
        CASE WHEN e.operator IS NOT NULL THEN 'entry'
          WHEN e.kind='HOLD' AND b.booked_by IS NOT NULL THEN 'booking'
          WHEN e.kind='USE' AND e.created_at=b.ends_at AND b.hour_settled=1 THEN 'settlement-rule'
          WHEN e.kind='RELEASE' AND e.created_at=b.starts_at AND b.hour_settled=1 AND b.approval_pending=1 THEN 'expiry-rule'
          ELSE 'unknown' END AS actor_source,
        c.recorded_at,o.request_id FROM hour_entries e LEFT JOIN bookings b ON b.id=e.booking_id
        LEFT JOIN business_changes c ON c.table_name='hour_entries' AND c.entity_key=json_object('id',e.id) AND c.verb='INSERT'
        LEFT JOIN change_origins o ON o.change_id=c.id;
      PRAGMA user_version=26;`);
  });
  // Portable persistent triggers keep row history even for maintenance or an older server.
  // This connection-only trigger adds the authenticated context in the same transaction.
  db.function('wbc_request_id', () => origins.getStore()?.requestId ?? null);
  db.function('wbc_actor', () => origins.getStore()?.actor ?? 'system:service');
  db.function('wbc_session_ref', () => origins.getStore()?.session ?? null);
  db.exec(`CREATE TEMP TRIGGER attach_origin AFTER INSERT ON main.business_changes BEGIN
    INSERT INTO change_origins VALUES(NEW.id,wbc_request_id(),wbc_actor(),wbc_session_ref()); END;`);
}

// Retain resolved business IDs and bounded export ranges. Search text, credentials and
// arbitrary URL segments are deliberately excluded, including for unmatched routes.
function safeScope(req: FastifyRequest) {
  const scope: Record<string,string> = {};
  const isId = (value: unknown): value is string => typeof value === 'string' &&
    /^(?:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|[1-9]\d{0,8}|parent|other-parent|new-parent)$/.test(value);
  for (const [key,value] of Object.entries(req.params ?? {}))
    if (isId(value)) scope[key] = value;
  if (isId(req.headers['x-player-id'])) scope.player = req.headers['x-player-id'];
  const query = req.query as Record<string,unknown> | undefined;
  for (const key of ['week','date','from','to','year','format']) {
    const value = query?.[key];
    if (typeof value === 'string' && /^(?:\d{4}(?:-\d{2}-\d{2})?|csv|pdf|preview)$/.test(value)) scope[key] = value;
  }
  return JSON.stringify(scope);
}

export function registerOperationLog(app: FastifyInstance, db: DatabaseSync, clock: () => Date) {
  const requests = new WeakMap<FastifyRequest, Origin>();
  const save = db.prepare(`INSERT INTO operation_events(request_id,phase,method,route,scope,actor,session_ref,status,error_code,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`);
  app.addHook('onRequest', (req, _reply, done) => {
    const url = req.url.split('?',1)[0];
    if (!url.startsWith('/api/') && !url.startsWith('/wbctraining/admin/api/')) return done();
    const origin: Origin = { requestId: randomUUID(), actor: 'anonymous' };
    requests.set(req,origin);
    // An unfinished operation remains visible even if the process terminates mid-request.
    save.run(origin.requestId!, 'start',req.method,req.routeOptions.url ?? '(unmatched)','{}',origin.actor,null,null,null,clock().toISOString());
    origins.run(origin,done);
  });
  app.addHook('onSend', async (req,reply,payload) => {
    const origin = requests.get(req);
    if (origin) {
      save.run(origin.requestId!,'finish',req.method,req.routeOptions.url ?? '(unmatched)',safeScope(req),origin.actor,origin.session ?? null,
        reply.statusCode,origin.error ?? null,clock().toISOString());
      requests.delete(req);
    }
    return payload;
  });
}
