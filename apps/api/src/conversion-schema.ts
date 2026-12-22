import type { DatabaseSync } from 'node:sqlite';
import { transaction } from './database.ts';

// Each change of billing starts another ledger cycle for the SAME reservation.
// Existing entries remain in cycle zero. Closing a cycle never edits an entry.
export function migrateConversions(db: DatabaseSync) {
  if (Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 28) return;
  transaction(db, () => {
    if (Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 28) return;
    db.exec(`
      CREATE TABLE class_conversions(
        id INTEGER PRIMARY KEY, class_id TEXT NOT NULL REFERENCES class_sessions(id),
        from_kind TEXT NOT NULL, to_kind TEXT NOT NULL, minutes INTEGER NOT NULL,
        reason TEXT NOT NULL, actor TEXT NOT NULL, created_at TEXT NOT NULL,
        CHECK(from_kind <> to_kind AND from_kind IN ('LARGE','SMALL') AND to_kind IN ('LARGE','SMALL'))
      ) STRICT;
      CREATE INDEX conversion_history ON class_conversions(class_id,id);
      CREATE TABLE conversion_seats(
        conversion_id INTEGER NOT NULL REFERENCES class_conversions(id),
        booking_id TEXT NOT NULL REFERENCES bookings(id), previous_cycle INTEGER NOT NULL,
        old_source TEXT NOT NULL, old_year INTEGER NOT NULL, old_waived INTEGER NOT NULL,
        source TEXT NOT NULL, year INTEGER NOT NULL, settled INTEGER NOT NULL,
        decision TEXT NOT NULL CHECK(decision IN ('TRANSFER','DEBT','WAIVE','KEEP','UNCHANGED')),
        debt INTEGER NOT NULL CHECK((decision='DEBT' AND debt>0) OR (decision<>'DEBT' AND debt=0)),
        PRIMARY KEY(conversion_id,booking_id)
      ) STRICT;
      CREATE INDEX converted_booking ON conversion_seats(booking_id,conversion_id);
      ALTER TABLE bookings ADD COLUMN hour_cycle INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE bookings ADD COLUMN hour_waived INTEGER NOT NULL DEFAULT 0 CHECK(hour_waived IN (0,1));
      ALTER TABLE hour_entries ADD COLUMN cycle INTEGER NOT NULL DEFAULT 0;
      DROP INDEX hour_booking_event;
      CREATE UNIQUE INDEX hour_booking_event ON hour_entries(booking_id,cycle,kind) WHERE booking_id IS NOT NULL;
    `);
    for (const table of ['class_conversions', 'conversion_seats']) {
      for (const verb of ['UPDATE', 'DELETE'])
        db.exec(`CREATE TRIGGER immutable_${table}_${verb}
        BEFORE ${verb} ON ${table} BEGIN SELECT RAISE(ABORT,'Append-only record'); END;`);
    }
    db.exec(`
      CREATE TRIGGER trace_class_conversions_INSERT AFTER INSERT ON class_conversions BEGIN
        INSERT INTO business_changes(table_name,verb,entity_key,current,recorded_at)
        VALUES('class_conversions','INSERT',json_object('id',NEW.id),
          json_object('class_id',NEW.class_id,'from',NEW.from_kind,'to',NEW.to_kind,'minutes',NEW.minutes),NEW.created_at);
      END;
      CREATE TRIGGER trace_conversion_seats_INSERT AFTER INSERT ON conversion_seats BEGIN
        INSERT INTO business_changes(table_name,verb,entity_key,current,recorded_at)
        VALUES('conversion_seats','INSERT',json_object('conversion_id',NEW.conversion_id,'booking_id',NEW.booking_id),
          json_object('decision',NEW.decision,'debt',NEW.debt,'source',NEW.source,'old_source',NEW.old_source),
          strftime('%Y-%m-%dT%H:%M:%fZ','now'));
      END;
      PRAGMA user_version=28;`);
  });
}
