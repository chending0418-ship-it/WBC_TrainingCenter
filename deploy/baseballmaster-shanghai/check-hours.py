"""Read-only reconciliation of booking lifecycles, reversals and hour balances in one SQLite snapshot."""
import argparse
import json
import sqlite3
from contextlib import closing
from pathlib import Path

CHECKS = {
    "booking_events": """
      SELECT count(*) FROM (
        SELECT b.id FROM bookings b LEFT JOIN hour_entries e ON e.booking_id=b.id
        WHERE b.hour_source IS NOT NULL GROUP BY b.id HAVING
          count(CASE WHEN e.kind='HOLD' THEN 1 END)<>1 OR
          count(CASE WHEN e.kind IN ('USE','RELEASE','CANCEL') THEN 1 END)<>
            CASE WHEN b.status='CANCELLED' OR b.hour_settled=1 THEN 1 ELSE 0 END OR
          count(CASE WHEN e.kind='USE' THEN 1 END)<>
            CASE WHEN b.status='CONFIRMED' AND b.hour_settled=1 AND b.approval_pending=0 THEN 1 ELSE 0 END)""",
    "booking_amounts": """
      SELECT count(*) FROM hour_entries e LEFT JOIN bookings b ON b.id=e.booking_id
      WHERE e.kind IN ('HOLD','USE','RELEASE','CANCEL') AND
      (b.id IS NULL OR b.hour_source IS NOT e.source OR e.player_id<>b.player_id OR e.year<>b.hour_year
       OR e.minutes<>b.points OR (e.kind='USE' AND e.delta<>-b.points)
       OR (e.kind IN ('RELEASE','HOLD') AND e.delta<>0))""",
    "entry_amounts": """
      SELECT count(*) FROM hour_entries WHERE minutes<0
      OR (kind IN ('HOLD','RELEASE','USE','CANCEL') AND booking_id IS NULL)
      OR (kind IN ('OPEN','CREDIT','ADJUST','REVERSE') AND booking_id IS NOT NULL)
      OR (kind='REVERSE')<>(original IS NOT NULL)
      OR (kind='OPEN' AND (source<>'PASS' OR delta<>0 OR minutes<>0))
      OR (kind='CREDIT' AND (source='PASS' OR delta<=0 OR minutes<>delta))
      OR (kind='ADJUST' AND (source='PASS' OR delta=0 OR minutes<>abs(delta)))
      OR (kind='REVERSE' AND minutes<>abs(delta))""",
    "reversals": """
      SELECT count(*) FROM hour_entries e LEFT JOIN hour_entries o ON o.id=e.original
      WHERE e.kind='REVERSE' AND (o.id IS NULL OR o.kind NOT IN ('OPEN','ADJUST','CREDIT')
      OR e.player_id<>o.player_id OR e.source<>o.source OR e.year<>o.year OR e.delta<>-o.delta)""",
    "negative_available": """
      WITH accounts AS (SELECT player_id,source,sum(delta) AS balance FROM hour_entries WHERE source<>'PASS' GROUP BY 1,2),
      holds AS (SELECT player_id,hour_source,sum(points) AS reserved FROM bookings WHERE hour_source IN ('SMALL','LARGE')
        AND status='CONFIRMED' AND hour_settled=0 AND (cancel_request_id IS NOT NULL
          OR approval_pending=0 OR starts_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')) GROUP BY 1,2)
      SELECT count(*) FROM (SELECT player_id,source AS src,sum(balance) AS n FROM
        (SELECT * FROM accounts UNION ALL SELECT player_id,hour_source,-reserved FROM holds)
        GROUP BY player_id,source HAVING sum(balance)<0)""",
    "annual_passes": """
      WITH totals AS (SELECT player_id,year,sum(CASE WHEN kind='OPEN' THEN 1 WHEN kind='REVERSE' AND booking_id IS NULL THEN -1 ELSE 0 END) AS active
        FROM hour_entries WHERE source='PASS' GROUP BY player_id,year),
      expected AS (SELECT player_id,year FROM totals WHERE active=1),
      missing AS (SELECT * FROM expected EXCEPT SELECT * FROM annual_passes),
      extra AS (SELECT * FROM annual_passes EXCEPT SELECT * FROM expected)
      SELECT (SELECT count(*) FROM missing)+(SELECT count(*) FROM extra)+(SELECT count(*) FROM totals WHERE active NOT IN (0,1))""",
}



def conversion_checks(db):
    """Reconstruct every funding cycle, including the original booking (cycle zero)."""
    db.execute("""
      CREATE TEMP VIEW billing_cycles AS
        SELECT id AS bid,hour_cycle AS cycle,hour_source AS source,hour_year AS year,hour_waived AS waived,
          (status='CANCELLED' OR hour_settled=1) AS closed,
          (status='CONFIRMED' AND hour_settled=1 AND approval_pending=0) AS used,0 AS reversed
          FROM bookings WHERE hour_source IS NOT NULL
        UNION ALL
        SELECT booking_id,previous_cycle,old_source,old_year,old_waived,1,settled,settled
          FROM conversion_seats WHERE decision IN ('TRANSFER','DEBT','WAIVE')""")
    db.execute("""
      CREATE TEMP VIEW lifecycle AS
        SELECT c.*, coalesce(s.settled,0) AS instant, s.decision,coalesce(s.debt,0) AS debt
        FROM billing_cycles c LEFT JOIN conversion_seats s ON s.booking_id=c.bid AND s.conversion_id=c.cycle;
    """)
    return {
        "booking_events": """
          SELECT count(*) FROM (
            SELECT c.bid,c.cycle FROM lifecycle c LEFT JOIN hour_entries e ON e.booking_id=c.bid AND e.cycle=c.cycle
            GROUP BY c.bid,c.cycle HAVING
              count(CASE WHEN e.kind='HOLD' THEN 1 END)<>(NOT c.waived AND NOT c.instant) OR
              count(CASE WHEN e.kind IN ('USE','RELEASE','CANCEL') THEN 1 END)<>(NOT c.waived AND c.closed) OR
              count(CASE WHEN e.kind='USE' THEN 1 END)<>(NOT c.waived AND c.used) OR
              count(CASE WHEN e.kind='REVERSE' THEN 1 END)<>(NOT c.waived AND c.reversed))""",
        "booking_amounts": """
          SELECT count(*) FROM hour_entries e LEFT JOIN bookings b ON b.id=e.booking_id
            LEFT JOIN lifecycle c ON c.bid=b.id AND c.cycle=e.cycle
          WHERE e.booking_id IS NOT NULL AND
            (c.bid IS NULL OR c.source IS NOT e.source OR e.player_id<>b.player_id OR e.year<>c.year
             OR e.minutes<>b.points OR (e.kind='USE' AND e.delta<>-b.points)
             OR (e.kind IN ('RELEASE','HOLD') AND e.delta<>0))""",
        "entry_amounts": CHECKS["entry_amounts"].replace("'ADJUST','REVERSE'", "'ADJUST'"),
        "reversals": """
          SELECT count(*) FROM hour_entries e LEFT JOIN hour_entries o ON o.id=e.original
          WHERE e.kind='REVERSE' AND (o.id IS NULL OR o.kind NOT IN ('OPEN','ADJUST','CREDIT','USE')
            OR e.booking_id IS NOT o.booking_id OR e.cycle<>o.cycle OR e.player_id<>o.player_id
            OR e.source<>o.source OR e.year<>o.year OR e.delta<>-o.delta)""",
        "conversion_links": """
          SELECT count(*) FROM (
            SELECT c.bid FROM lifecycle c WHERE c.cycle<>0 AND (c.decision IS NULL OR
              c.decision NOT IN ('TRANSFER','WAIVE','DEBT') OR c.waived<>(c.decision='WAIVE'))
            UNION ALL SELECT s.booking_id FROM conversion_seats s
              JOIN class_conversions h ON h.id=s.conversion_id JOIN bookings b ON b.id=s.booking_id
              LEFT JOIN lifecycle l ON l.bid=s.booking_id AND l.cycle=s.conversion_id
              WHERE b.class_id<>h.class_id OR h.minutes<>b.points OR s.previous_cycle>=s.conversion_id OR
                (s.decision IN ('TRANSFER','WAIVE','DEBT') AND
                  (l.bid IS NULL OR l.source<>s.source OR l.year<>s.year OR
                   (s.source='SMALL')<>(h.to_kind='SMALL'))))""",
        # Recreate the exact increase in shortfall at each hold or immediate charge.
        # A prior debt never excuses a later unexplained overdraft.
        "negative_available": """
          WITH steps AS (
            SELECT e.id,e.player_id,e.source,
              e.delta+CASE WHEN e.kind='HOLD' THEN -e.minutes
                WHEN e.kind IN ('RELEASE','CANCEL','USE') AND l.instant=0 THEN e.minutes ELSE 0 END AS step,
              CASE WHEN e.kind='HOLD' OR (e.kind='USE' AND l.instant=1) THEN l.debt ELSE 0 END AS authorized
            FROM hour_entries e LEFT JOIN lifecycle l ON l.bid=e.booking_id AND l.cycle=e.cycle
            WHERE e.source<>'PASS'),
          balances AS (SELECT *,sum(step) OVER (PARTITION BY player_id,source ORDER BY id) AS available FROM steps)
          SELECT count(*) FROM balances WHERE max(0,max(0,-available)-max(0,step-available))<>authorized""",
    }


def check(db):
    checks = CHECKS.copy()
    if db.execute("PRAGMA user_version").fetchone()[0] >= 28:
        checks.update(conversion_checks(db))
    return {key: db.execute(sql).fetchone()[0] for key, sql in checks.items()}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("database", type=Path)
    parser.add_argument("--player", help="Show this player's postings, in posting order, with reconstructed balances")
    args = parser.parse_args()
    with closing(sqlite3.connect(args.database.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        db.row_factory = sqlite3.Row
        db.execute("BEGIN")
        if args.player:
            immediate = ("WHEN kind='USE' AND EXISTS(SELECT 1 FROM conversion_seats s "
                         "WHERE s.booking_id=t.booking_id AND s.conversion_id=t.cycle AND s.settled=1) THEN 0"
                         if db.execute("PRAGMA user_version").fetchone()[0] >= 28 else "")
            for row in db.execute(f"""SELECT t.*,
                sum(delta) OVER account AS posted_balance_minutes,
                sum(CASE {immediate} WHEN kind='HOLD' THEN minutes WHEN kind='USE' THEN -minutes
                  WHEN kind='RELEASE' THEN -minutes WHEN kind='CANCEL' THEN -minutes ELSE 0 END)
                  OVER account AS held_minutes
                FROM hour_trace t WHERE player_id=?
                WINDOW account AS (PARTITION BY source,CASE WHEN source='PASS' THEN year ELSE 0 END
                  ORDER BY id ROWS UNBOUNDED PRECEDING)
                ORDER BY id""", (args.player,)):
                print(json.dumps(dict(row), ensure_ascii=False))
        results = check(db)
        print(json.dumps(results))
        raise SystemExit(int(any(results.values())))
