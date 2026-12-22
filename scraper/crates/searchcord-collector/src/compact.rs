//! Explicit creation of a writable compact copy. Existing collections keep
//! their layout. Every saved page owns its blocks and commits them with its cursor.
use crate::Result;
use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use searchcord_archive::payload;
use std::path::Path;

#[derive(Clone, Copy)]
struct Location {
    block: i64,
    slot: usize,
}

pub(crate) struct Batch<'db> {
    db: &'db Connection,
    block: payload::Block,
    next: i64,
    stamp: Option<(String, String, String, i64)>,
}

impl<'db> Batch<'db> {
    pub(crate) fn for_write(db: &'db Connection) -> Result<Option<Self>> {
        let version: i64 = db.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if version != payload::VERSION {
            return Ok(None);
        }
        Self::new(db).map(Some)
    }

    fn new(db: &'db Connection) -> Result<Self> {
        if db.is_autocommit() {
            return Err("Payload blocks require a transaction".into());
        }
        let next = db.query_row(
            "SELECT coalesce(max(id),0)+1 FROM payload_blocks",
            [],
            |row| row.get(0),
        )?;
        Ok(Self {
            db,
            block: payload::Block::new()?,
            next,
            stamp: None,
        })
    }

    fn push(&mut self, id: i64, text: &str) -> Result<Location> {
        if self.block.needs_flush(text) {
            self.flush()?;
        }
        Ok(Location {
            block: self.next,
            slot: self.block.push(id, text)?,
        })
    }

    pub(crate) fn flush(&mut self) -> Result<()> {
        if let Some(data) = self.block.take()? {
            self.db
                .prepare_cached("INSERT INTO payload_blocks(id,data) VALUES (?,?)")?
                .execute(params![self.next, data])?;
            self.next = self
                .next
                .checked_add(1)
                .ok_or("Archive block IDs exhausted")?;
        }
        Ok(())
    }

    // A page of messages usually shares one timestamp, event and source.
    fn observation(&mut self, at: &str, event: &str, source: &str) -> Result<i64> {
        if let Some((a, e, s, id)) = &self.stamp
            && a == at
            && e == event
            && s == source
        {
            return Ok(*id);
        }
        let values = [at, event, source];
        self.db
            .prepare_cached(
                "INSERT INTO payload_observations(at,event,source)
            VALUES(?,?,?) ON CONFLICT(at,event,source) DO NOTHING",
            )?
            .execute(values)?;
        let id = self
            .db
            .prepare_cached(
                "SELECT id FROM payload_observations
            WHERE at=? AND event=? AND source=?",
            )?
            .query_row(values, |row| row.get(0))?;
        self.stamp = Some((at.into(), event.into(), source.into(), id));
        Ok(id)
    }

    fn revise(
        &self,
        id: i64,
        stamp: i64,
        loc: Option<Location>,
        revision: Option<i64>,
    ) -> Result<()> {
        self.db
            .prepare_cached(
                "INSERT INTO revision_payloads
             (revision_id,message_id,observation,block_id,slot) VALUES(?,?,?,?,?)",
            )?
            .execute(params![
                revision,
                id,
                stamp,
                loc.map(|x| x.block),
                loc.map(|x| x.slot)
            ])?;
        Ok(())
    }

    pub(crate) fn legacy(&mut self, id: i64, now: &str, text: &str) -> Result<()> {
        let loc = self.push(id, text)?;
        let stamp = self.observation(now, "message", "legacy_archive")?;
        self.revise(id, stamp, Some(loc), None)
    }

    pub(crate) fn record(
        &mut self,
        id: i64,
        now: &str,
        source: &str,
        text: &str,
        changed: bool,
        files: bool,
    ) -> Result<()> {
        if !changed {
            // A refresh has no revision to reference. Overwrite its timestamp
            // in place so repeated polling cannot accumulate orphan observations.
            self.db
                .prepare_cached(
                    "UPDATE current_payloads SET refreshed_at=?,complete=1
                WHERE message_id=?",
                )?
                .execute(params![now, id])?;
            return Ok(());
        }
        let stamp = self.observation(now, "message", source)?;
        let loc = self.push(id, text)?;
        self.revise(id, stamp, Some(loc), None)?;
        self.db
            .prepare_cached(
                "INSERT INTO current_payloads
              (message_id,block_id,slot,first_seen,complete,has_attachments)
              VALUES(?1,?2,?3,?4,1,?5) ON CONFLICT(message_id) DO UPDATE SET
              block_id=excluded.block_id,slot=excluded.slot,refreshed_at=?6,
              complete=1,deleted=NULL,has_attachments=excluded.has_attachments",
            )?
            .execute(params![id, loc.block, loc.slot, stamp, files, now])?;
        Ok(())
    }

    pub(crate) fn delete(
        &mut self,
        id: i64,
        now: &str,
        source: &str,
        legacy: Option<&str>,
    ) -> Result<()> {
        let deletion = self.observation(now, "deleted", source)?;
        if let Some(text) = legacy {
            let loc = self.push(id, text)?;
            let seen = self.observation(now, "message", "legacy_archive")?;
            self.revise(id, seen, Some(loc), None)?;
            self.db
                .prepare_cached(
                    "INSERT INTO current_payloads
               (message_id,block_id,slot,first_seen,deleted,complete,has_attachments)
               VALUES(?1,?2,?3,?4,?5,0,0)",
                )?
                .execute(params![id, loc.block, loc.slot, seen, deletion])?;
        } else {
            self.db
                .prepare_cached("UPDATE current_payloads SET deleted=? WHERE message_id=?")?
                .execute(params![deletion, id])?;
        }
        self.revise(id, deletion, None, None)
    }
}

pub fn copy(source: &Path, destination: &Path) -> Result<u64> {
    Ok(copy_with_sizes(source, destination)?.messages)
}

pub(crate) struct CopyReport {
    pub(crate) messages: u64,
    pub(crate) before_bytes: u64,
    pub(crate) after_bytes: u64,
}

pub(crate) fn preview(source: &Path) -> Result<(u64, bool)> {
    let mut db = Connection::open_with_flags(source, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let tx = db.transaction()?;
    let version = tx.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))?;
    Ok((database_bytes(&tx, "main")?, version == 11))
}

fn database_bytes(db: &Connection, schema: &str) -> Result<u64> {
    let pages = db.pragma_query_value(Some(schema), "page_count", |row| row.get::<_, u64>(0))?;
    let page_size = db.pragma_query_value(Some(schema), "page_size", |row| row.get::<_, u64>(0))?;
    Ok(pages * page_size)
}

/// Build beside the requested destination. Never replace an existing file or
/// change the source. SQLite's read transaction includes committed WAL frames.
pub(crate) fn copy_with_sizes(source: &Path, destination: &Path) -> Result<CopyReport> {
    let source = source.canonicalize()?;
    if !source.is_file() || destination.try_exists()? {
        return Err("Use an existing archive and a new output file".into());
    }
    for suffix in ["-wal", "-shm", "-journal"] {
        let mut sidecar = destination.as_os_str().to_owned();
        sidecar.push(suffix);
        if destination
            .as_os_str()
            .to_string_lossy()
            .to_ascii_lowercase()
            .ends_with(suffix)
            || Path::new(&sidecar).try_exists()?
        {
            return Err("Choose a new database filename without existing SQLite sidecars".into());
        }
    }
    let parent = destination
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let mut uri = url::Url::from_file_path(source).map_err(|_| "Invalid input path")?;
    uri.query_pairs_mut().append_pair("mode", "ro");
    let out = tempfile::Builder::new()
        .prefix(".compact-")
        .suffix(".sqlite")
        .tempfile_in(parent)?;
    let (messages, before_bytes) = {
        let mut db = Connection::open(out.path())?;
        db.execute("ATTACH DATABASE ? AS original", [uri.as_str()])?;
        convert(&mut db)?
    };
    out.as_file().sync_all()?;
    let after_bytes = out.as_file().metadata()?.len();
    out.persist_noclobber(destination).map_err(|e| e.error)?;
    Ok(CopyReport {
        messages,
        before_bytes,
        after_bytes,
    })
}

fn copy_metadata(db: &Connection) -> Result<()> {
    let tables=db.prepare(
        "SELECT name FROM original.sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*'"
    )?.query_map([],|r|r.get::<_,String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
    let mut seen = std::collections::BTreeSet::new();
    for name in tables {
        if matches!(name.as_str(), "message_payloads" | "message_revisions") {
            let expected = if name == "message_payloads" {
                [
                    "message_id",
                    "payload",
                    "first_seen_at",
                    "last_seen_at",
                    "deleted_at",
                    "complete",
                ]
            } else {
                [
                    "revision_id",
                    "message_id",
                    "observed_at",
                    "event",
                    "source",
                    "payload",
                ]
            };
            let fields = db
                .prepare("SELECT name FROM pragma_table_xinfo(?,'original')")?
                .query_map([&name], |r| r.get::<_, String>(0))?
                .collect::<rusqlite::Result<std::collections::BTreeSet<_>>>()?;
            if fields != expected.into_iter().map(String::from).collect() {
                return Err(format!("Unexpected columns in {name}").into());
            }
            continue;
        }
        if matches!(
            name.as_str(),
            "messages_fts" | "messages_fts_data" | "messages_fts_idx" | "messages_fts_config"
        ) {
            continue;
        }
        // Only copy columns and tables defined by this build. Upgraded v11
        // databases may have a different physical order for the same columns.
        if !name
            .bytes()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == b'_')
            || !crate::storage::SCHEMA.contains(&format!("CREATE TABLE {name} ("))
        {
            return Err("Unrecognized collection table. The source was kept.".into());
        }
        let columns = |schema: &str| -> Result<std::collections::BTreeSet<String>> {
            Ok(db
                .prepare(&format!("PRAGMA {schema}.table_xinfo({name})"))?
                .query_map([], |row| row.get::<_, String>(1))?
                .collect::<rusqlite::Result<_>>()?)
        };
        let fields = columns("main")?;
        if fields != columns("original")? || fields.is_empty() {
            return Err(format!("Unexpected columns in {name}").into());
        }
        let fields = fields
            .into_iter()
            .map(|n| format!("\"{n}\""))
            .collect::<Vec<_>>()
            .join(",");
        db.execute(
            &format!(
                "INSERT INTO main.{name}({fields}) SELECT {fields} FROM original.{name} NOT INDEXED"
            ),
            [],
        )?;
        seen.insert(name);
    }
    for section in crate::storage::SCHEMA.lines() {
        if let Some(name) = section
            .strip_prefix("CREATE TABLE ")
            .and_then(|v| v.split_whitespace().next())
            && !matches!(name, "message_payloads" | "message_revisions")
            && !seen.contains(name)
        {
            return Err(format!("Missing collection table {name}").into());
        }
    }
    Ok(())
}

fn copy_revisions(db: &Connection) -> Result<()> {
    let mut batch = Batch::new(db)?;
    let mut statement = db.prepare(
        "SELECT revision_id,message_id,observed_at,event,source,payload
        FROM original.message_revisions ORDER BY revision_id",
    )?;
    let mut rows = statement.query([])?;
    while let Some(row) = rows.next()? {
        let id = row.get(1)?;
        let stamp = batch.observation(
            row.get_ref(2)?.as_str()?,
            row.get_ref(3)?.as_str()?,
            row.get_ref(4)?.as_str()?,
        )?;
        let entry = row
            .get_ref(5)?
            .as_str_or_null()?
            .map(|body| batch.push(id, body))
            .transpose()?;
        batch.revise(id, stamp, entry, Some(row.get(0)?))?;
    }
    batch.flush()
}

fn copy_current(db: &Connection) -> Result<()> {
    let mut batch = Batch::new(db)?;
    let mut statement=db.prepare("SELECT message_id,payload,first_seen_at,last_seen_at,deleted_at,complete,
         json_array_length(payload,'$.attachments')>0 FROM original.message_payloads ORDER BY message_id")?;
    let mut latest = db.prepare(
        "SELECT block_id,slot,observation,o.at=?2 FROM revision_payloads r
         JOIN payload_observations o ON o.id=r.observation WHERE message_id=?1
         AND block_id IS NOT NULL ORDER BY revision_id DESC LIMIT 1",
    )?;
    let mut matches =
        db.prepare("SELECT searchcord_payload(data,?2,?3)=?4 FROM payload_blocks WHERE id=?1")?;
    let mut insert = db.prepare(
        "INSERT INTO current_payloads
        (message_id,block_id,slot,first_seen,refreshed_at,deleted,complete,has_attachments)
        VALUES(?,?,?,?,?,?,?,?)",
    )?;
    let mut rows = statement.query([])?;
    while let Some(row) = rows.next()? {
        let id: i64 = row.get(0)?;
        let body = row.get_ref(1)?.as_str()?;
        let first_at = row.get_ref(2)?.as_str()?;
        let last_at = row.get_ref(3)?.as_str()?;
        let previous = latest
            .query_row(params![id, first_at], |r| {
                Ok((
                    Location {
                        block: r.get(0)?,
                        slot: r.get(1)?,
                    },
                    r.get::<_, i64>(2)?,
                    r.get::<_, bool>(3)?,
                ))
            })
            .optional()?;
        // A current payload may predate revision tracking or differ from its
        // last observation. Reuse only after an exact byte comparison.
        let loc = match previous {
            Some((p, _, _))
                if matches
                    .query_row(params![p.block, p.slot, id, body], |r| r.get::<_, bool>(0))? =>
            {
                p
            }
            _ => batch.push(id, body)?,
        };
        let first = match previous {
            Some((_, observation, true)) => observation,
            _ => batch.observation(first_at, "", "")?,
        };
        let refreshed = (first_at != last_at).then_some(last_at);
        let deleted = row
            .get_ref(4)?
            .as_str_or_null()?
            .map(|s| batch.observation(s, "", ""))
            .transpose()?;
        let files = row.get::<_, Option<bool>>(6)?.unwrap_or(false);
        insert.execute(params![
            id,
            loc.block,
            loc.slot,
            first,
            refreshed,
            deleted,
            row.get::<_, i64>(5)?,
            files
        ])?;
    }
    batch.flush()
}

// Compare the decoded output with the input, including the exact JSON bytes,
// deletion records, observation times, sources and original revision IDs.
fn verify_rows(db: &Connection, fields: &str, table: &str, key: &str) -> Result<u64> {
    let sql = |name: &str| format!("SELECT {fields} FROM {name}.{table} ORDER BY {key}");
    let mut a = db.prepare(&sql("original"))?;
    let mut b = db.prepare(&sql("main"))?;
    let n = a.column_count();
    let (mut old, mut new) = (a.query([])?, b.query([])?);
    let mut count = 0;
    loop {
        match (old.next()?, new.next()?) {
            (None, None) => return Ok(count),
            (Some(x), Some(y)) => {
                for i in 0..n {
                    if x.get_ref(i)? != y.get_ref(i)? {
                        return Err(format!("Verification mismatch in {table}").into());
                    }
                }
                count += 1;
            }
            _ => return Err(format!("Row count changed for {table}").into()),
        }
    }
}

fn convert(db: &mut Connection) -> Result<(u64, u64)> {
    payload::install_reader(db)?;
    db.execute_batch("PRAGMA main.journal_mode=DELETE; PRAGMA main.cache_size=-65536;")?;
    let tx = db.transaction()?;
    let version: i64 = tx.query_row("PRAGMA original.user_version", [], |r| r.get(0))?;
    if version != searchcord_archive::COLLECTION_SCHEMA_VERSION || version != 11 {
        return Err("Compaction requires a standard schema v11 collection archive".into());
    }
    let before_bytes = database_bytes(&tx, "original")?;
    let legacy:bool=tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM original.settings WHERE key='token' AND coalesce(value,'')<>'')",
        [],|r|r.get(0))?;
    let tokens = tx
        .query_row(
            "SELECT value FROM original.settings WHERE key='saved_tokens'",
            [],
            |r| r.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten();
    let inline_tokens = if let Some(text) = tokens.filter(|s| !s.is_empty()) {
        let entries: Vec<serde_json::Value> = serde_json::from_str(&text)?;
        entries.iter().any(|entry| entry.get("token").is_some())
    } else {
        false
    };
    if legacy || inline_tokens {
        return Err("Move legacy credentials to the vault before compacting".into());
    }
    let schema = crate::storage::SCHEMA.replace("\r\n", "\n");
    let compact = include_str!("compact.sql").replace("\r\n", "\n");
    let mut remaining = Vec::new();
    for sql in schema
        .split("\n\n")
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if [
            "CREATE TABLE message_payloads ",
            "CREATE TABLE message_revisions ",
            "CREATE INDEX idx_revisions_message",
            "CREATE TRIGGER messages_payload_delete",
            "PRAGMA user_version",
        ]
        .iter()
        .any(|prefix| sql.starts_with(prefix))
        {
            continue;
        }
        if sql.starts_with("CREATE INDEX ")
            || sql.starts_with("CREATE TRIGGER ")
            || sql.starts_with("CREATE VIEW ")
        {
            remaining.push(sql);
        } else {
            tx.execute_batch(sql)?;
        }
    }
    for sql in compact.split("\n\n").map(str::trim) {
        if sql.starts_with("CREATE INDEX ") || sql.starts_with("CREATE TRIGGER ") {
            remaining.push(sql);
        } else {
            tx.execute_batch(sql)?;
        }
    }
    eprintln!("Copying searchable messages and metadata");
    copy_metadata(&tx)?;
    // Incoming rows are ordered by capture, not by snowflake. Pack the unique
    // ID index before the rest of the build reuses its old pages.
    tx.execute_batch("REINDEX main.messages;")?;
    eprintln!("Packing message history");
    copy_revisions(&tx)?;
    for sql in remaining {
        tx.execute_batch(sql)?;
    }
    eprintln!("Matching current messages to their saved versions");
    copy_current(&tx)?;
    eprintln!("Rebuilding the search index");
    tx.execute_batch(
        "INSERT INTO messages_fts(messages_fts) VALUES('rebuild');
        INSERT INTO messages_fts(messages_fts) VALUES('optimize');
        INSERT INTO messages_fts(messages_fts,rank) VALUES ('integrity-check',1);",
    )?;
    tx.pragma_update(None, "user_version", payload::VERSION)?;
    eprintln!("Verifying messages, current payloads and every revision");
    let count = verify_rows(
        &tx,
        "rowid,id,channel_id,guild_id,author_id,content,image_urls",
        "messages",
        "rowid",
    )?;
    verify_rows(
        &tx,
        "message_id,payload,first_seen_at,last_seen_at,deleted_at,complete",
        "message_payloads",
        "message_id",
    )?;
    verify_rows(
        &tx,
        "revision_id,message_id,observed_at,event,source,payload",
        "message_revisions",
        "revision_id",
    )?;
    if tx.query_row("PRAGMA main.quick_check(1)", [], |r| r.get::<_, String>(0))? != "ok" {
        return Err("The compact output failed SQLite verification".into());
    }
    tx.commit()?;
    Ok((count, before_bytes))
}
