import { DatabaseSync } from 'node:sqlite';
import { configureOperationLog } from './operation-log.ts';
import { migrateConversions } from './conversion-schema.ts';
import { migrateHours } from './training-hours.ts';
import { migratePlayers } from './player-migration.ts';
import { addDays, dateAt, venueDate } from './time.ts';

export const privateVenue = '训练室 B';

export function openDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL');
  if (Number(db.prepare('PRAGMA user_version').get()?.user_version) < 20) {
    initializeLegacySchema(db);
    migratePlayers(db);
  }
  if (Number(db.prepare('PRAGMA user_version').get()?.user_version) < 21) {
    transaction(db, () => {
      if (Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 21) return;
      db.exec(`CREATE TABLE parent_display_names (
        user_id TEXT PRIMARY KEY REFERENCES users(id), nickname TEXT NOT NULL
      ) STRICT; PRAGMA user_version = 21;`);
    });
  }
  if (Number(db.prepare('PRAGMA user_version').get()?.user_version) < 22) {
    transaction(db, () => {
      if (Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 22) return;
      db.exec(`CREATE TABLE announcements (
        id INTEGER PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL, published_at TEXT NOT NULL,
        published INTEGER NOT NULL DEFAULT 1, revision INTEGER NOT NULL DEFAULT 1
      ) STRICT;
      CREATE INDEX published_announcements ON announcements(id DESC) WHERE published=1;
      CREATE TABLE announcement_reads (
        announcement_id INTEGER NOT NULL REFERENCES announcements(id), parent_id TEXT NOT NULL REFERENCES users(id),
        revision INTEGER NOT NULL, PRIMARY KEY (announcement_id,parent_id)
      ) STRICT;
      PRAGMA user_version=22;`);
    });
  }
  if (Number(db.prepare('PRAGMA user_version').get()?.user_version) < 23) migrateHours(db);
  if (Number(db.prepare('PRAGMA user_version').get()?.user_version) < 24) {
    transaction(db, () => {
      if (Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 24) return;
      db.exec(`ALTER TABLE coaches ADD COLUMN display_order INTEGER NOT NULL DEFAULT 0;
        WITH ranked AS MATERIALIZED (
          SELECT id, row_number() OVER (ORDER BY enabled DESC, name, id) AS position FROM coaches
        ) UPDATE coaches SET display_order=(SELECT position FROM ranked WHERE ranked.id=coaches.id);
        PRAGMA user_version=24;`);
    });
  }
  if (Number(db.prepare('PRAGMA user_version').get()?.user_version) < 25) {
    transaction(db, () => {
      if (Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 25) return;
      db.exec(`ALTER TABLE bookings ADD COLUMN cancel_request_id TEXT;
        ALTER TABLE bookings ADD COLUMN last_denied_cancel_id TEXT;
        CREATE INDEX bookings_cancel_review ON bookings(starts_at) WHERE cancel_request_id IS NOT NULL;
        PRAGMA user_version=25;`);
    });
  }
  configureOperationLog(db);
  // Keep the original player, registration, links and all financial history intact.
  // Only active records can be selected for new business.
  if (Number(db.prepare('PRAGMA user_version').get()?.user_version) < 27) transaction(db, () => {
    if (Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 27) return;
    db.exec(`
      ALTER TABLE players ADD COLUMN archived_at TEXT;
      CREATE VIEW active_players AS SELECT * FROM players WHERE archived_at IS NULL;
      CREATE VIEW active_children AS SELECT c.* FROM children c JOIN active_players p ON p.id=c.player_id;
      CREATE VIEW active_registrations AS SELECT r.* FROM registrations r JOIN active_players p ON p.id=r.player_id;
      CREATE VIEW active_parent_players AS SELECT l.* FROM parent_players l JOIN active_players p ON p.id=l.player_id;
      PRAGMA user_version=27;`);
  });
  migrateConversions(db);
  if (Number(db.prepare('PRAGMA user_version').get()?.user_version) < 29) transaction(db, () => {
    if (Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 29) return;
    // A class can be removed by editing its recurring template. Keep old links resolvable as closed.
    db.exec(`CREATE TABLE IF NOT EXISTS course_shares (
      token_hash TEXT PRIMARY KEY, activity_hash TEXT UNIQUE NOT NULL, class_id TEXT NOT NULL,
      sender TEXT NOT NULL, revision TEXT NOT NULL, expires_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS course_shares_expiry ON course_shares(expires_at);
    PRAGMA user_version=29;`);
  });
  if (Number(db.prepare('PRAGMA user_version').get()?.user_version) < 30) transaction(db, () => {
    if (Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 30) return;
    // Notice data is derived from a class snapshot. Recurring sessions may be removed independently.
    db.exec(`CREATE TABLE IF NOT EXISTS training_notice_drafts (
      class_id TEXT NOT NULL, fingerprint TEXT NOT NULL, draft TEXT NOT NULL, created_at TEXT NOT NULL,
      PRIMARY KEY (class_id, fingerprint)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS training_notice_edits (
      class_id TEXT NOT NULL, fingerprint TEXT NOT NULL, items TEXT NOT NULL, revision TEXT NOT NULL,
      PRIMARY KEY (class_id, fingerprint)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS training_notice_images (
      courses TEXT PRIMARY KEY, revisions TEXT NOT NULL UNIQUE, layer BLOB NOT NULL, saved_at TEXT NOT NULL
    ) STRICT;
    PRAGMA user_version=30;`);
  });
  if (Number(db.prepare('PRAGMA user_version').get()?.user_version) < 31) transaction(db, () => {
    if (Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 31) return;
    // Independent of class sessions and current coach names. Each revision is
    // immutable, while the operation log records only its identity and order.
    db.exec(`CREATE TABLE IF NOT EXISTS manual_training_notices (
      seq INTEGER PRIMARY KEY, notice_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision > 0),
      draft TEXT NOT NULL CHECK(json_valid(draft)), updated_at TEXT NOT NULL,
      UNIQUE(notice_id,revision)
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS trace_manual_training_notices_INSERT AFTER INSERT ON manual_training_notices BEGIN
      INSERT INTO business_changes(table_name,verb,entity_key,current,recorded_at)
      VALUES ('manual_training_notices','INSERT',json_object('notice_id',NEW.notice_id),
        json_object('seq',NEW.seq,'revision',NEW.revision),strftime('%Y-%m-%dT%H:%M:%fZ','now'));
    END;
    CREATE TRIGGER IF NOT EXISTS immutable_manual_training_notices_UPDATE BEFORE UPDATE ON manual_training_notices
      BEGIN SELECT RAISE(ABORT,'Append-only record'); END;
    CREATE TRIGGER IF NOT EXISTS immutable_manual_training_notices_DELETE BEFORE DELETE ON manual_training_notices
      BEGIN SELECT RAISE(ABORT,'Append-only record'); END;
    PRAGMA user_version=31;`);
  });
  if (Number(db.prepare('PRAGMA user_version').get()?.user_version) < 32) transaction(db, () => {
    if (Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 32) return;
    // Old notices stay off the agenda. Index the Shanghai date without duplicating
    // plans or constructing bookable class_sessions for club-only trainings.
    if (!db.prepare("SELECT 1 FROM pragma_table_info('manual_training_notices') WHERE name='scheduled'").get()) {
      db.exec(`ALTER TABLE manual_training_notices ADD COLUMN scheduled INTEGER NOT NULL DEFAULT 0
        CHECK(scheduled IN (0,1))`);
    }
    db.exec(`CREATE INDEX IF NOT EXISTS manual_agenda_date
      ON manual_training_notices(json_extract(draft,'$.date')) WHERE scheduled=1;
    DROP TRIGGER IF EXISTS trace_manual_training_notices_INSERT;
    CREATE TRIGGER trace_manual_training_notices_INSERT AFTER INSERT ON manual_training_notices BEGIN
      INSERT INTO business_changes(table_name,verb,entity_key,current,recorded_at)
      VALUES ('manual_training_notices','INSERT',json_object('notice_id',NEW.notice_id),
        json_object('seq',NEW.seq,'revision',NEW.revision,'scheduled',NEW.scheduled),strftime('%Y-%m-%dT%H:%M:%fZ','now'));
    END;
    PRAGMA user_version=32;`);
  });
  return db;
}

export function initializeLegacySchema(db: DatabaseSync) {
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY
    ) STRICT;
    CREATE TABLE IF NOT EXISTS children (
      guardian_id TEXT PRIMARY KEY REFERENCES users(id),
      name TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS coaches (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      points_per_slot INTEGER NOT NULL CHECK (points_per_slot > 0)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS class_sessions (
      id TEXT PRIMARY KEY,
      coach_id TEXT NOT NULL REFERENCES coaches(id),
      title TEXT NOT NULL,
      venue TEXT NOT NULL,
      starts_at TEXT NOT NULL,
      ends_at TEXT NOT NULL,
      points INTEGER NOT NULL CHECK (points > 0),
      capacity INTEGER NOT NULL CHECK (capacity > 0),
      status TEXT NOT NULL DEFAULT 'PUBLISHED' CHECK (status IN ('PUBLISHED', 'CLOSED')),
      CHECK (starts_at < ends_at)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS coach_availability (
      coach_id TEXT NOT NULL REFERENCES coaches(id),
      weekday INTEGER NOT NULL CHECK (weekday BETWEEN 0 AND 6),
      start_minute INTEGER NOT NULL,
      end_minute INTEGER NOT NULL,
      PRIMARY KEY (coach_id, weekday, start_minute),
      CHECK (0 <= start_minute AND start_minute < end_minute AND end_minute <= 1440)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS coach_exceptions (
      coach_id TEXT NOT NULL REFERENCES coaches(id),
      starts_at TEXT NOT NULL,
      ends_at TEXT NOT NULL,
      CHECK (starts_at < ends_at)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS bookings (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES children(guardian_id),
      type TEXT NOT NULL CHECK (type IN ('GROUP', 'PRIVATE')),
      class_id TEXT REFERENCES class_sessions(id),
      coach_id TEXT NOT NULL REFERENCES coaches(id),
      title TEXT NOT NULL,
      venue TEXT NOT NULL,
      starts_at TEXT NOT NULL,
      ends_at TEXT NOT NULL,
      points INTEGER NOT NULL CHECK (points > 0),
      request_key TEXT NOT NULL,
      request_payload TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'CONFIRMED' CHECK (status IN ('CONFIRMED', 'CANCELLED')),
      created_at TEXT NOT NULL,
      cancelled_at TEXT,
      UNIQUE (user_id, request_key),
      CHECK ((type = 'GROUP') = (class_id IS NOT NULL)),
      CHECK (starts_at < ends_at)
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS active_class_booking
      ON bookings (class_id, user_id) WHERE status = 'CONFIRMED' AND class_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS active_coach_booking
      ON bookings (coach_id, starts_at) WHERE status = 'CONFIRMED' AND type = 'PRIVATE';
    CREATE INDEX IF NOT EXISTS active_user_booking
      ON bookings (user_id, starts_at) WHERE status = 'CONFIRMED';
    CREATE INDEX IF NOT EXISTS published_class_time
      ON class_sessions (starts_at, coach_id) WHERE status = 'PUBLISHED';
    CREATE TABLE IF NOT EXISTS ledger (
      id INTEGER PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      booking_id TEXT REFERENCES bookings(id),
      source TEXT NOT NULL,
      delta INTEGER NOT NULL CHECK (delta <> 0),
      reason TEXT NOT NULL,
      created_at TEXT NOT NULL
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS debit_per_booking
      ON ledger (booking_id) WHERE source = 'BOOKING';
    CREATE UNIQUE INDEX IF NOT EXISTS seed_credit_per_user
      ON ledger (user_id) WHERE source = 'SEED';
    CREATE INDEX IF NOT EXISTS ledger_by_user ON ledger (user_id, id);
  `);
  transaction(db, () => {
    if (Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 1) return;
    db.exec(`
      ALTER TABLE ledger ADD COLUMN operator TEXT;
      ALTER TABLE ledger ADD COLUMN reference TEXT;
      CREATE TABLE staff_requests (
        request_key TEXT PRIMARY KEY, action TEXT NOT NULL, payload TEXT NOT NULL, result TEXT NOT NULL
      ) STRICT;
      CREATE TABLE audit_logs (
        id INTEGER PRIMARY KEY, actor TEXT NOT NULL, action TEXT NOT NULL, entity_id TEXT NOT NULL, created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX audit_by_entity ON audit_logs (entity_id, action);
      CREATE TABLE class_templates (
        id TEXT PRIMARY KEY, coach_id TEXT NOT NULL REFERENCES coaches(id),
        title TEXT NOT NULL, venue TEXT NOT NULL, first_date TEXT NOT NULL,
        weekdays TEXT NOT NULL, start_minutes TEXT NOT NULL,
        duration INTEGER NOT NULL, capacity INTEGER NOT NULL, points INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE template_occurrences (
        template_id TEXT NOT NULL REFERENCES class_templates(id),
        starts_at TEXT NOT NULL, class_id TEXT NOT NULL UNIQUE REFERENCES class_sessions(id),
        PRIMARY KEY (template_id, starts_at)
      ) STRICT;
      PRAGMA user_version = 1;
    `);
  });
  transaction(db, () => {
    if (Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 2) return;
    db.exec(`
      ALTER TABLE coach_exceptions ADD COLUMN exception_id TEXT;
      ALTER TABLE coach_exceptions ADD COLUMN reason TEXT NOT NULL DEFAULT '停用时段';
      UPDATE coach_exceptions SET exception_id = lower(hex(randomblob(16)));
      CREATE UNIQUE INDEX coach_exception_id ON coach_exceptions (exception_id);
      PRAGMA user_version = 2;
    `);
  });
  transaction(db, () => {
    if (Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 3) return;
    db.exec(`
      ALTER TABLE ledger ADD COLUMN reversal_of INTEGER REFERENCES ledger(id);
      CREATE UNIQUE INDEX ledger_reversal_once ON ledger (reversal_of) WHERE reversal_of IS NOT NULL;
      PRAGMA user_version = 3;
    `);
  });
  transaction(db, () => {
    if (Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 4) return;
    db.exec(`
      CREATE TABLE course_types (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL COLLATE NOCASE UNIQUE,
        max_students INTEGER NOT NULL CHECK (max_students BETWEEN 1 AND 500),
        refund_basis_points INTEGER NOT NULL CHECK (refund_basis_points BETWEEN 0 AND 10000)
      ) STRICT;
      ALTER TABLE class_templates ADD COLUMN course_type_id TEXT REFERENCES course_types(id);
      ALTER TABLE class_sessions ADD COLUMN course_type_id TEXT REFERENCES course_types(id);
      PRAGMA user_version = 4;
    `);
  });
  transaction(db, () => {
    if (Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 5) return;
    db.exec(`
      ALTER TABLE bookings ADD COLUMN refund_points INTEGER NOT NULL DEFAULT 0 CHECK (refund_points BETWEEN 0 AND points);
      UPDATE bookings SET refund_points = COALESCE((
        SELECT bookings.points * t.refund_basis_points / 10000
        FROM class_sessions s JOIN course_types t ON t.id = s.course_type_id
        WHERE s.id = bookings.class_id
      ), 0) WHERE status = 'CONFIRMED' AND class_id IS NOT NULL;
      CREATE UNIQUE INDEX refund_per_booking ON ledger (booking_id) WHERE source = 'BOOKING_REFUND';
      PRAGMA user_version = 5;
    `);
  });
  transaction(db, () => {
    if (Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 6) return;
    db.exec(`
      ALTER TABLE coaches ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1));
      ALTER TABLE class_templates ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1));
      ALTER TABLE template_occurrences ADD COLUMN manual_override INTEGER NOT NULL DEFAULT 0 CHECK (manual_override IN (0, 1));
      UPDATE template_occurrences AS o SET manual_override = 1 WHERE EXISTS (
        SELECT 1 FROM class_sessions s JOIN class_templates t ON t.id = o.template_id
        WHERE s.id = o.class_id AND (s.status <> 'PUBLISHED' OR s.starts_at <> o.starts_at
          OR s.coach_id <> t.coach_id OR s.title <> t.title OR s.venue <> t.venue
          OR s.points <> t.points OR s.capacity <> t.capacity OR s.course_type_id IS NOT t.course_type_id
          OR CAST(strftime('%s', s.ends_at) AS INTEGER) - CAST(strftime('%s', s.starts_at) AS INTEGER) <> t.duration * 60)
      );
      CREATE TABLE parent_contacts (
        user_id TEXT PRIMARY KEY REFERENCES users(id),
        name TEXT NOT NULL,
        phone TEXT NOT NULL
      ) STRICT;
      PRAGMA user_version = 6;
    `);
  });
  transaction(db, () => {
    if (Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 7) return;
    db.exec(`
      ALTER TABLE bookings ADD COLUMN approval_pending INTEGER NOT NULL DEFAULT 0 CHECK (approval_pending IN (0, 1));
      ALTER TABLE children ADD COLUMN birth_month TEXT;
      ALTER TABLE children ADD COLUMN gender TEXT CHECK (gender IN ('MALE', 'FEMALE'));
      PRAGMA user_version = 7;
    `);
  });
  transaction(db, () => {
    if (Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 8) return;
    db.exec(`
      ALTER TABLE coaches ADD COLUMN private_course_type_id TEXT REFERENCES course_types(id);
      PRAGMA user_version = 8;
    `);
  });
  transaction(db, () => {
    if (Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 9) return;
    db.exec(`
      CREATE TABLE wechat_accounts (
        user_id TEXT PRIMARY KEY REFERENCES users(id),
        app_id TEXT NOT NULL,
        open_id TEXT NOT NULL,
        is_admin INTEGER NOT NULL DEFAULT 0 CHECK (is_admin IN (0, 1)),
        coach_id TEXT REFERENCES coaches(id),
        UNIQUE (app_id, open_id),
        UNIQUE (app_id, coach_id)
      ) STRICT;
      CREATE TABLE wechat_sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES wechat_accounts(user_id),
        active_role TEXT CHECK (active_role IN ('PARENT', 'COACH', 'ADMIN')),
        expires_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX wechat_sessions_expiry ON wechat_sessions(expires_at);
      PRAGMA user_version = 9;
    `);
  });
  transaction(db, () => {
    if (Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 10) return;
    db.exec(`
      ALTER TABLE coaches ADD COLUMN avatar_key TEXT;
      ALTER TABLE coaches ADD COLUMN avatar_jpeg BLOB;
      PRAGMA user_version = 10;
    `);
  });
  transaction(db, () => {
    if (Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 11) return;
    db.exec(`
      CREATE TABLE registrations (
        user_id TEXT PRIMARY KEY REFERENCES children(guardian_id),
        status TEXT NOT NULL CHECK (status IN ('PENDING', 'APPROVED', 'RETURNED')),
        submitted_at TEXT NOT NULL, reviewed_at TEXT, reason TEXT,
        contact_name TEXT, contact_phone TEXT,
        revision TEXT NOT NULL, reviewed_revision TEXT
      ) STRICT;
      CREATE INDEX registration_queue ON registrations(status, submitted_at);
      INSERT INTO registrations (user_id, status, submitted_at, reviewed_at, contact_name, contact_phone, revision)
        SELECT c.guardian_id, 'APPROVED', strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now'),
          p.name, p.phone, lower(hex(randomblob(16))) FROM children c
        LEFT JOIN parent_contacts p ON p.user_id = c.guardian_id
        WHERE c.birth_month IS NOT NULL AND c.gender IS NOT NULL;
      PRAGMA user_version = 11;
    `);
  });
  transaction(db, () => {
    if (Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 12) return;
    db.exec(`
      CREATE TABLE IF NOT EXISTS notification_outbox (
        id INTEGER PRIMARY KEY,
        event_key TEXT NOT NULL,
        kind TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('ADMIN', 'PARENT')),
        user_id TEXT NOT NULL REFERENCES users(id),
        app_id TEXT NOT NULL,
        open_id TEXT NOT NULL,
        payload TEXT NOT NULL CHECK (json_valid(payload)),
        created_at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'SENDING', 'SENT', 'SKIPPED', 'FAILED', 'UNKNOWN')),
        attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        next_attempt_at INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        superseded_at INTEGER,
        UNIQUE (event_key, user_id),
        CHECK ((role = 'ADMIN' AND kind IN ('REGISTRATION_SUBMITTED', 'BOOKING_SUBMITTED'))
            OR (role = 'PARENT' AND kind IN ('REGISTRATION_APPROVED', 'REGISTRATION_RETURNED',
                'BOOKING_CONFIRMED', 'BOOKING_REJECTED', 'BOOKING_CANCELLED')))
      ) STRICT;
      CREATE INDEX IF NOT EXISTS notifications_due ON notification_outbox(status, next_attempt_at, id);
      CREATE INDEX IF NOT EXISTS wechat_admin_recipients ON wechat_accounts(app_id) WHERE is_admin = 1;
      CREATE TABLE IF NOT EXISTS wechat_subscription_grants (
        id INTEGER PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id),
        app_id TEXT NOT NULL,
        open_id TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('ADMIN', 'PARENT')),
        template_id TEXT NOT NULL,
        request_key TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        after_delivery_id INTEGER NOT NULL DEFAULT 0 CHECK (after_delivery_id >= 0),
        invalidated_at INTEGER,
        claimed_delivery INTEGER UNIQUE REFERENCES notification_outbox(id),
        UNIQUE (user_id, request_key, template_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS available_subscription_grants
        ON wechat_subscription_grants(user_id, app_id, open_id, role, template_id, created_at, id)
        WHERE claimed_delivery IS NULL AND invalidated_at IS NULL;
      CREATE TRIGGER IF NOT EXISTS invalidate_changed_wechat_subscriptions
      AFTER UPDATE OF app_id, open_id, is_admin ON wechat_accounts
      WHEN OLD.app_id <> NEW.app_id OR OLD.open_id <> NEW.open_id OR (OLD.is_admin = 1 AND NEW.is_admin = 0)
      BEGIN
        DELETE FROM wechat_sessions WHERE user_id = OLD.user_id AND (OLD.app_id <> NEW.app_id OR OLD.open_id <> NEW.open_id);
        UPDATE wechat_subscription_grants SET invalidated_at = CAST(unixepoch('subsec') * 1000 AS INTEGER)
          WHERE user_id = OLD.user_id AND app_id = OLD.app_id AND open_id = OLD.open_id AND invalidated_at IS NULL
            AND (OLD.app_id <> NEW.app_id OR OLD.open_id <> NEW.open_id OR role = 'ADMIN');
        UPDATE notification_outbox SET status = 'SKIPPED', last_error = 'RECIPIENT_CHANGED'
          WHERE user_id = OLD.user_id AND app_id = OLD.app_id AND open_id = OLD.open_id AND status = 'PENDING'
            AND (OLD.app_id <> NEW.app_id OR OLD.open_id <> NEW.open_id OR role = 'ADMIN');
      END;
      CREATE TRIGGER IF NOT EXISTS invalidate_deleted_wechat_subscriptions AFTER DELETE ON wechat_accounts BEGIN
        UPDATE wechat_subscription_grants SET invalidated_at = CAST(unixepoch('subsec') * 1000 AS INTEGER)
          WHERE user_id = OLD.user_id AND app_id = OLD.app_id AND open_id = OLD.open_id AND invalidated_at IS NULL;
        UPDATE notification_outbox SET status = 'SKIPPED', last_error = 'RECIPIENT_CHANGED'
          WHERE user_id = OLD.user_id AND app_id = OLD.app_id AND open_id = OLD.open_id AND status = 'PENDING';
      END;
      PRAGMA user_version = 12;
    `);
  });
  transaction(db, () => {
    if (Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 13) return;
    db.exec(`
      ALTER TABLE coaches ADD COLUMN points_90 INTEGER NOT NULL DEFAULT 1 CHECK (points_90 > 0);
      ALTER TABLE coaches ADD COLUMN points_120 INTEGER NOT NULL DEFAULT 1 CHECK (points_120 > 0);
      UPDATE coaches SET points_90 = (points_per_slot * 3 + 1) / 2, points_120 = points_per_slot * 2;
      UPDATE staff_requests SET result = json_set(result,
        '$.points90', (json_extract(result, '$.pointsPerSlot') * 3 + 1) / 2,
        '$.points120', json_extract(result, '$.pointsPerSlot') * 2)
        WHERE action = 'COACH_CREATED';
      PRAGMA user_version = 13;
    `);
  });
  transaction(db, () => {
    if (Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 14) return;
    db.exec(`
      CREATE TABLE class_extra_coaches (
        class_id TEXT NOT NULL REFERENCES class_sessions(id) ON DELETE CASCADE,
        coach_id TEXT NOT NULL REFERENCES coaches(id), position INTEGER NOT NULL CHECK (position > 0),
        PRIMARY KEY (class_id, coach_id), UNIQUE (class_id, position)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS classes_by_primary_coach ON class_sessions(coach_id);
      CREATE INDEX class_extra_by_coach ON class_extra_coaches(coach_id, class_id);
      CREATE TABLE template_extra_coaches (
        template_id TEXT NOT NULL REFERENCES class_templates(id) ON DELETE CASCADE,
        coach_id TEXT NOT NULL REFERENCES coaches(id), position INTEGER NOT NULL CHECK (position > 0),
        PRIMARY KEY (template_id, coach_id), UNIQUE (template_id, position)
      ) STRICT;
      CREATE VIEW class_coach_assignments AS
        SELECT id AS class_id, coach_id, 0 AS position FROM class_sessions
        UNION ALL SELECT class_id, coach_id, position FROM class_extra_coaches;
      CREATE VIEW template_coach_assignments AS
        SELECT id AS template_id, coach_id, 0 AS position FROM class_templates
        UNION ALL SELECT template_id, coach_id, position FROM template_extra_coaches;
      ALTER TABLE bookings ADD COLUMN group_coach_names TEXT;
      UPDATE bookings SET group_coach_names = (SELECT name FROM coaches WHERE id = bookings.coach_id)
        WHERE type = 'GROUP';
      PRAGMA user_version = 14;
    `);
  });
  transaction(db, () => {
    if (Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 15) return;
    db.exec('ALTER TABLE class_sessions ADD COLUMN deleted_at TEXT; PRAGMA user_version = 15');
  });
  // Rebuild the parent table to replace global name uniqueness with active-name uniqueness.
  if (Number(db.prepare('PRAGMA user_version').get()?.user_version) < 16) {
    db.exec('PRAGMA foreign_keys = OFF');
    try {
      transaction(db, () => {
        if (Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 16) return;
        db.exec(`
          CREATE TABLE course_types_v16 (
            id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE,
            max_students INTEGER NOT NULL CHECK (max_students BETWEEN 1 AND 500),
            refund_basis_points INTEGER NOT NULL CHECK (refund_basis_points BETWEEN 0 AND 10000),
            status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'REPLACED', 'DELETED'))
          ) STRICT;
          INSERT INTO course_types_v16 (id, name, max_students, refund_basis_points)
            SELECT id, name, max_students, refund_basis_points FROM course_types;
          DROP TABLE course_types;
          ALTER TABLE course_types_v16 RENAME TO course_types;
          CREATE UNIQUE INDEX course_types_active_name ON course_types(name) WHERE status = 'ACTIVE';
          PRAGMA user_version = 16;
        `);
        if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('Course type migration failed foreign key check');
      });
    } finally {
      db.exec('PRAGMA foreign_keys = ON');
    }
  }
  transaction(db, () => {
    if (Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 17) return;
    db.exec(`
      ALTER TABLE children ADD COLUMN jersey_number TEXT;
      ALTER TABLE ledger ADD COLUMN training_title TEXT;
      ALTER TABLE ledger ADD COLUMN training_start TEXT;
      ALTER TABLE wechat_accounts ADD COLUMN is_parent INTEGER NOT NULL DEFAULT 1 CHECK (is_parent IN (0, 1));
      PRAGMA user_version = 17;
    `);
  });
  transaction(db, () => {
    if (Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 18) return;
    db.exec(`
      ALTER TABLE class_sessions ADD COLUMN training_plan TEXT NOT NULL DEFAULT '';
      ALTER TABLE class_templates ADD COLUMN training_plan TEXT NOT NULL DEFAULT '';
      PRAGMA user_version = 18;
    `);
  });
  transaction(db, () => {
    if (Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 19) return;
    db.exec(`ALTER TABLE coaches ADD COLUMN introduction TEXT NOT NULL DEFAULT '';
      PRAGMA user_version = 19;`);
  });
}

export function transaction<T>(db: DatabaseSync, write: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = write();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export const mockProfiles = ['parent', 'other-parent', 'new-parent'] as const;

export function seedDemo(db: DatabaseSync, now: Date): void {
  transaction(db, () => {
    const user = db.prepare('INSERT OR IGNORE INTO users VALUES (?)');
    const child = db.prepare('INSERT OR IGNORE INTO children (player_id, name, birth_month, gender) VALUES (?, ?, ?, ?)');
    const credit = db.prepare(`
      INSERT OR IGNORE INTO ledger (player_id, source, delta, reason, created_at)
      VALUES (?, 'SEED', ?, '演示积分入账', ?)
    `);
    for (const profile of mockProfiles) {
      user.run(profile);
      db.prepare('INSERT OR IGNORE INTO players(id,legacy_parent_id) VALUES (?,?)').run(profile,profile);
      credit.run(profile, 320, now.toISOString());
    }
    for (const id of ['parent','other-parent']) {
      if (!db.prepare('SELECT 1 FROM hour_entries WHERE player_id=? LIMIT 1').get(id)) {
        for (const source of ['LARGE','SMALL']) db.prepare(`INSERT INTO hour_entries(player_id,source,year,kind,delta,minutes,reason,created_at)
          VALUES (?,?,?,'CREDIT',1200,1200,'演示课时',?)`).run(id,source,source==='SMALL'?0:Number(venueDate(now).slice(0,4)),now.toISOString());
      }
    }
    child.run('parent', '陈同学', '2016-08', 'MALE');
    child.run('other-parent', '张同学', '2017-03', 'FEMALE');

    const seedRegistration = db.prepare(`
      INSERT OR IGNORE INTO registrations (player_id, submitted_by, status, submitted_at, reviewed_at, revision)
      VALUES (?, ?, 'APPROVED', ?, ?, lower(hex(randomblob(16))))
    `);
    for (const userId of ['parent', 'other-parent']) {
      seedRegistration.run(userId, userId, now.toISOString(), now.toISOString());
      db.prepare(`INSERT OR IGNORE INTO parent_players VALUES (?, ?, 'CREATE', 'APPROVED', lower(hex(randomblob(16))), ?)`)
        .run(userId, userId, now.toISOString());
    }

    // TODO: product decision — 线下实收换算与课程积分定价，以下均为种子数据。
    // Seed weekly hours once. An empty day can be an intentional staff edit.
    if (db.prepare('SELECT COUNT(*) AS n FROM coaches').get()?.n === 0) db.exec(`
      INSERT OR IGNORE INTO coaches (id, name, points_per_slot, points_90, points_120) VALUES
        ('li', '李晨', 30, 45, 60), ('wang', '王悦', 25, 38, 50);
      WITH weekdays(day) AS (VALUES (0), (1), (2), (3), (4), (5), (6)),
           windows(start_minute, end_minute) AS (VALUES (540, 600), (600, 720), (840, 1080), (1080, 1260))
      INSERT OR IGNORE INTO coach_availability
      SELECT id, day, start_minute, end_minute FROM coaches, weekdays, windows;
    `);
    const session = db.prepare(`
      INSERT OR IGNORE INTO class_sessions
        (id, coach_id, title, venue, starts_at, ends_at, points, capacity,class_kind)
      VALUES (?, ?, ?, '训练室 A', ?, ?, ?, ?, ?)
    `);
    const today = venueDate(now);
    for (let i = 0; i < 30; i++) {
      const date = addDays(today, i);
      session.run(date + '-strength', 'li', '力量基础', dateAt(date, 600), dateAt(date, 660), 60, 2, 'SMALL');
      session.run(date + '-stability', 'wang', '核心与稳定', dateAt(date, 1140), dateAt(date, 1200), 60, 8, 'LARGE');
    }
  });
}

export function audit(db: DatabaseSync, actor: string, action: string, entityId: string, createdAt: string) {
  db.prepare('INSERT INTO audit_logs (actor, action, entity_id, created_at) VALUES (?, ?, ?, ?)')
    .run(actor, action, entityId, createdAt);
}
