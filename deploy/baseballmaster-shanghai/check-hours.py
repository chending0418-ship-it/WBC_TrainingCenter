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
      WITH totals AS (SELECT player_id,year,sum(CASE kind WHEN 'OPEN' THEN 1 WHEN 'REVERSE' THEN -1 ELSE 0 END) AS active
        FROM hour_entries WHERE source='PASS' GROUP BY player_id,year),
      expected AS (SELECT player_id,year FROM totals WHERE active=1),
      missing AS (SELECT * FROM expected EXCEPT SELECT * FROM annual_passes),
      extra AS (SELECT * FROM annual_passes EXCEPT SELECT * FROM expected)
      SELECT (SELECT count(*) FROM missing)+(SELECT count(*) FROM extra)+(SELECT count(*) FROM totals WHERE active NOT IN (0,1))""",
}


def check(db):
    return {key: db.execute(sql).fetchone()[0] for key, sql in CHECKS.items()}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("database", type=Path)
    parser.add_argument("--player", help="Show this player's postings, in posting order, with reconstructed balances")
    args = parser.parse_args()
    with closing(sqlite3.connect(args.database.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        db.row_factory = sqlite3.Row
        db.execute("BEGIN")
        if args.player:
            for row in db.execute("""SELECT t.*,
                sum(delta) OVER account AS posted_balance_minutes,
                sum(CASE kind WHEN 'HOLD' THEN minutes WHEN 'USE' THEN -minutes
                  WHEN 'RELEASE' THEN -minutes WHEN 'CANCEL' THEN -minutes ELSE 0 END)
                  OVER account AS held_minutes
                FROM hour_trace t WHERE player_id=?
                WINDOW account AS (PARTITION BY source,CASE WHEN source='PASS' THEN year ELSE 0 END
                  ORDER BY id ROWS UNBOUNDED PRECEDING)
                ORDER BY id""", (args.player,)):
                print(json.dumps(dict(row), ensure_ascii=False))
        results = check(db)
        print(json.dumps(results))
        raise SystemExit(int(any(results.values())))
