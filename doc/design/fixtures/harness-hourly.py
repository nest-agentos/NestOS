"""SQLite prototype with synthetic, complete per-session snapshots. Run with Python 3."""
import sqlite3

db = sqlite3.connect(":memory:")
db.executescript("""
CREATE TABLE source(
 id INTEGER PRIMARY KEY, scope TEXT NOT NULL, profile TEXT NOT NULL,
 session TEXT NOT NULL, revision TEXT, generation INTEGER NOT NULL DEFAULT 0,
 UNIQUE(scope,profile,session));
CREATE TABLE hourly(
 source INTEGER NOT NULL REFERENCES source(id), utc_hour INTEGER CHECK(utc_hour%3600=0),
 provider TEXT, model TEXT, input INTEGER NOT NULL CHECK(input>=0),
 output INTEGER NOT NULL CHECK(output>=0), cache_read INTEGER NOT NULL CHECK(cache_read>=0),
 cache_write INTEGER NOT NULL CHECK(cache_write>=0),
 reasoning INTEGER NOT NULL CHECK(reasoning BETWEEN 0 AND output),
 PRIMARY KEY(source,utc_hour,provider,model)) STRICT, WITHOUT ROWID;
CREATE INDEX hour_lookup ON hourly(utc_hour,source);
""")


def reconcile(key, generation, revision, rows, complete=True):
    # Read generation before scanning. Never overwrite totals with a partial scan.
    if not complete or not revision:
        return "incomplete"
    with db:
        db.execute("BEGIN IMMEDIATE")
        db.execute("INSERT INTO source(scope,profile,session) VALUES(?,?,?) "
                   "ON CONFLICT(scope,profile,session) DO NOTHING", key)
        sid, old, version = db.execute(
            "SELECT id,revision,generation FROM source WHERE scope=? AND profile=? AND session=?", key
        ).fetchone()
        if old == revision:
            return "duplicate"
        if version != generation:
            return "stale"
        db.execute("DELETE FROM hourly WHERE source=?", (sid,))
        db.executemany("INSERT INTO hourly VALUES(?,?,?,?,?,?,?,?,?)",
                       ((sid, *row) for row in rows))
        db.execute("UPDATE source SET revision=?,generation=generation+1 WHERE id=?", (revision,sid))
    return "updated"


def query(scope, end=7200):
    # Reasoning is already included in output.
    return db.execute("""
        SELECT utc_hour,SUM(input+output+cache_read+cache_write)
        FROM hourly h JOIN source s ON s.id=h.source
        WHERE s.scope=? AND utc_hour>=0 AND utc_hour<?
        GROUP BY utc_hour ORDER BY utc_hour
    """, (scope, end)).fetchall()


def verify():
    key = ("r1:x1", "codex", "example")
    rows = [(0,"p","m",20,10,5,0,3), (3600,"p","m",1,2,0,0,1)]
    assert reconcile(key,0,"a",rows) == "updated"
    assert reconcile(key,0,"a",rows) == "duplicate"
    assert query(key[0]) == [(0,35),(3600,3)]
    assert query(key[0],3600) == [(0,35)]
    assert query("r1:x2") == []
    assert reconcile(key,1,"b",[],False) == "incomplete"
    assert reconcile(key,1,"b",rows[1:]) == "updated"
    assert reconcile(key,0,"a",rows) == "stale"
    try:
        reconcile(key,2,"c",[rows[0],rows[0]])
    except sqlite3.IntegrityError:
        pass
    else:
        raise AssertionError("invalid batch accepted")
    assert query(key[0]) == [(3600,3)]
    print("OK: duplicate, hour bounds, scope, incomplete, correction, stale, rollback")


if __name__ == "__main__":
    verify()
