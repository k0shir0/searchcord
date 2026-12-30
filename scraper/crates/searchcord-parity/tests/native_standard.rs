use searchcord_archive::{Archive, SearchOptions, search::Query};
use searchcord_parity::{Harness, performance};
use serde_json::json;
use std::{fs, time::Duration};

#[test]
fn native_standard_reads_match_python_with_filters_dates_and_full_cursor_scans() {
    let mut h = performance::fixture(600);
    let mut archive = Archive::new(h.archive(), true);
    archive.scan_window = 32;
    for q in ["", "common", "rare needle", "Hé", "%", "_", "!"] {
        for scan in [false, true] {
            let mut options = SearchOptions {
                q: q.into(),
                limit: 17,
                scan,
                ..Default::default()
            };
            let mut all = vec![];
            for _ in 0..80 {
                let page = archive.search_records(&options).unwrap();
                let expected=h.command(json!({"op":"archive_read","method":"search","window":32,"args":{"q":q,"scan":scan,"limit":17,"before":options.before}}));
                assert_eq!(json!(page.next_cursor), expected["next_cursor"]);
                assert_eq!(page.partial, expected["partial"]);
                assert_eq!(
                    page.records.len(),
                    expected["messages"].as_array().unwrap().len()
                );
                all.extend(page.records.iter().map(|r| r.id.clone()));
                if !page.has_more {
                    break;
                }
                options.before = Some(page.next_cursor.unwrap().parse().unwrap());
            }
            assert!(
                all.windows(2)
                    .all(|ids| ids[0].parse::<i64>().unwrap() > ids[1].parse::<i64>().unwrap())
            );
            let expected: i64 = h
                .database()
                .query_row(
                    "SELECT COUNT(*) FROM messages WHERE content LIKE ? ESCAPE '!'",
                    [format!("%{}%", searchcord_archive::search::like_literal(q))],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(all.len(), expected as usize);
        }
    }
    for date in ["2025-12-15", "20251215", "2025-W51-1", "2025W511"] {
        let options = SearchOptions {
            date_from: Some(date.into()),
            date_to: Some(date.into()),
            author_id: Some("000100".into()),
            ..Default::default()
        };
        let page = archive.search_records(&options).unwrap();
        assert_eq!(page.records.len(), 10);
        assert!(
            page.records
                .iter()
                .all(|r| r.author_id.as_deref() == Some("100"))
        );
    }
    for (field, value) in [
        ("author_id", "１２"),
        ("guild_id", "0"),
        ("channel_id", "x"),
    ] {
        let mut raw = json!({});
        raw[field] = json!(value);
        let options: SearchOptions = serde_json::from_value(raw).unwrap();
        assert_eq!(archive.search_records(&options).unwrap_err().status, 400);
    }
    for date in ["2026-02-30", "0000-01-01", "tomorrow", "2025-1-2"] {
        let options = SearchOptions {
            date_from: Some(date.into()),
            ..Default::default()
        };
        assert_eq!(
            archive.search_records(&options).unwrap_err().detail,
            "Enter a valid UTC date."
        );
    }
}

#[test]
fn native_standard_counts_match_literal_search_with_or_without_filter_stats() {
    let h = performance::fixture(600);
    let archive = Archive::new(h.archive(), false);
    let options = SearchOptions {
        q: "% _ !".into(),
        author_id: Some("000100".into()),
        guild_id: Some("1".into()),
        channel_id: Some("20".into()),
        date_from: Some("2025-12-15".into()),
        date_to: Some("2025-12-15".into()),
        before: Some(performance::BASE + 128 * performance::STEP),
        ..Default::default()
    };
    let writer = h.database();
    for schema_change in [
        None,
        Some("DROP INDEX idx_au_id; DROP INDEX idx_ch_id; DROP INDEX idx_gd_id;"),
        Some("DELETE FROM stats_counts WHERE kind IN ('author', 'guild', 'channel');"),
        Some("DROP TABLE stats_counts; PRAGMA user_version=9;"),
    ] {
        if let Some(sql) = schema_change {
            writer.execute_batch(sql).unwrap();
        }
        assert_eq!(archive.search_count(&options).unwrap(), 2);
        for (q, expected) in [("rare needle", 1), ("common", 1), ("absent % _ !", 0)] {
            let query = SearchOptions {
                q: q.into(),
                ..options.clone()
            };
            assert_eq!(archive.search_count(&query).unwrap(), expected, "{q}");
        }
    }
}

#[test]
fn native_standard_count_checks_exact_matches_beyond_the_trigram_probe() {
    let h = performance::fixture(640);
    let archive = Archive::new(h.archive(), false);
    let options = SearchOptions {
        q: "abcdef".into(),
        author_id: Some("101".into()),
        ..Default::default()
    };
    let writer = h.database();
    // Use a larger scope estimate so the small fixture exercises all three plans.
    writer
        .execute(
            "UPDATE stats_counts SET count=1536 WHERE kind='author' AND key='101'",
            [],
        )
        .unwrap();
    writer
        .execute(
            "UPDATE messages SET content='abc bcd cde def' WHERE author_id=101",
            [],
        )
        .unwrap();
    assert_eq!(archive.search_count(&options).unwrap(), 0);

    let last_match = performance::BASE + 385 * performance::STEP;
    writer
        .execute(
            "UPDATE messages SET content='abcdef' WHERE id=?",
            [last_match],
        )
        .unwrap();
    for last_row in [256, 512] {
        writer
            .execute(
                "UPDATE messages SET content='abc bcd cde def' WHERE rowid<=? AND id!=?",
                [last_row, last_match],
            )
            .unwrap();
        assert_eq!(archive.search_count(&options).unwrap(), 1);
    }
    assert_eq!(
        archive
            .search_count(&SearchOptions {
                before: Some(last_match),
                ..options
            })
            .unwrap(),
        0
    );
}

#[test]
fn native_connections_are_readonly_preserve_versions_and_pin_live_wal() {
    let h = performance::fixture(17);
    let original = fs::read(h.archive()).unwrap();
    {
        let session = Archive::new(h.archive(), true).connect().unwrap();
        assert!(
            session
                .database()
                .execute("DELETE FROM messages", [])
                .is_err()
        );
    }
    assert_eq!(fs::read(h.archive()).unwrap(), original);
    h.database().execute_batch("PRAGMA user_version=9").unwrap();
    assert_eq!(
        Archive::new(h.archive(), true)
            .search_records(&SearchOptions::default())
            .unwrap()
            .records
            .len(),
        17
    );
    assert_eq!(
        h.database()
            .query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        9
    );
    let writer = h.database();
    writer.execute_batch("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; UPDATE messages SET content='live WAL' WHERE rowid=1;").unwrap();
    assert_eq!(
        Archive::new(h.archive(), true)
            .connect()
            .err()
            .unwrap()
            .status,
        503
    );
    let live = Archive::new(h.archive(), false);
    let session = live.connect().unwrap();
    assert_eq!(
        session
            .database()
            .query_row("SELECT content FROM messages WHERE rowid=1", [], |r| r
                .get::<_, String>(
                0
            ))
            .unwrap(),
        "live WAL"
    );
    writer
        .execute("UPDATE messages SET content='later WAL' WHERE rowid=1", [])
        .unwrap();
    assert_eq!(
        session
            .database()
            .query_row("SELECT content FROM messages WHERE rowid=1", [], |r| r
                .get::<_, String>(
                0
            ))
            .unwrap(),
        "live WAL"
    );
    drop(session);
    assert_eq!(
        live.raw_search(&Query {
            q: "later WAL".into(),
            ..Default::default()
        })
        .unwrap()
        .records
        .len(),
        1
    );
}

#[test]
fn native_missing_unsupported_and_deadline_failures_are_controlled() {
    let h = Harness::new().unwrap();
    let path = h.root().join("absent.db");
    let archive = Archive::new(&path, false);
    assert_eq!(
        archive.connect().err().unwrap().detail,
        "Archive not found. Set SEARCHCORD_DATA_DIR to an existing archive."
    );
    assert!(!path.exists());
    let h = performance::fixture(17);
    h.database().execute_batch("PRAGMA user_version=8").unwrap();
    assert_eq!(
        Archive::new(h.archive(), true)
            .connect()
            .err()
            .unwrap()
            .status,
        503
    );
    h.database()
        .execute_batch("PRAGMA user_version=10")
        .unwrap();
    let archive = Archive::new(h.archive(), true).with_query_timeout(Duration::from_millis(1));
    let session = archive.connect().unwrap();
    let error=session.database().query_row("WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<100000000) SELECT SUM(x) FROM n",[],|r|r.get::<_,i64>(0)).unwrap_err();
    assert_eq!(searchcord_archive::ArchiveError::from(error).status, 408);
}

#[test]
fn stable_search_keeps_jumps_counts_and_cursors_aligned_after_new_arrivals() {
    let h = performance::fixture(1600);
    let archive = Archive::new(h.archive(), false);
    let mut options = SearchOptions {
        stable: true,
        limit: 50,
        q: "% _ !".into(),
        date_from: Some("2025-12-15".into()),
        ..Default::default()
    };
    let first = archive.search(&options).unwrap();
    let max = performance::BASE + 1599 * performance::STEP;
    assert_eq!(first["max_id"], max.to_string());
    let writer = h.database();
    writer.execute("WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<60)
        INSERT INTO messages(id,channel_id,guild_id,author_id,content) SELECT ?+x,20,1,100,'% _ !' FROM n",[max]).unwrap();
    assert_eq!(archive.search_count(&options).unwrap(), 1660);
    options.max_id = Some(max);
    assert_eq!(archive.search_count(&options).unwrap(), 1600);
    options.before = Some(first["next_cursor"].as_str().unwrap().parse().unwrap());
    let cursor = archive.search_records(&options).unwrap();
    options.before = None;
    options.offset = Some(50);
    let jumped = archive.search_records(&options).unwrap();
    assert_eq!(jumped.records, cursor.records);
    assert_eq!(
        jumped.records[0].id,
        (max - 50 * performance::STEP).to_string()
    );
    options.offset = Some(1);
    options.q = "rare needle".into();
    assert_eq!(
        archive.search_records(&options).unwrap().records[0].id,
        performance::BASE.to_string()
    );
}

#[test]
fn cancellation_interrupts_a_broad_count() {
    let h = performance::fixture(1600);
    let archive = Archive::new(h.archive(), false).with_cancellation(std::sync::Arc::new(
        std::sync::atomic::AtomicBool::new(true),
    ));
    assert_eq!(
        archive
            .search_count(&SearchOptions {
                q: "common".into(),
                ..Default::default()
            })
            .unwrap_err()
            .status,
        408
    );
}
