-- Version 12 keeps v11's search tables and stores immutable payloads in pages.
CREATE TABLE payload_blocks (
    id INTEGER PRIMARY KEY,
    data BLOB NOT NULL
);

CREATE TABLE payload_observations (
    id INTEGER PRIMARY KEY,
    at TEXT NOT NULL, event TEXT NOT NULL, source TEXT NOT NULL,
    UNIQUE (at, event, source)
);

CREATE TABLE current_payloads (
    message_id INTEGER PRIMARY KEY, block_id INTEGER NOT NULL, slot INTEGER NOT NULL,
    first_seen INTEGER NOT NULL, refreshed_at TEXT, deleted INTEGER,
    complete INTEGER NOT NULL, has_attachments INTEGER NOT NULL
);

CREATE TABLE revision_payloads (
    revision_id INTEGER PRIMARY KEY, message_id INTEGER NOT NULL,
    observation INTEGER NOT NULL, block_id INTEGER, slot INTEGER,
    CHECK ((block_id IS NULL) = (slot IS NULL))
);

CREATE VIEW message_payloads AS
    SELECT p.message_id,
           searchcord_payload((SELECT data FROM payload_blocks WHERE id=p.block_id),
                              p.slot,p.message_id) payload,
           (SELECT at FROM payload_observations WHERE id=p.first_seen) first_seen_at,
           COALESCE(p.refreshed_at,(SELECT at FROM payload_observations WHERE id=p.first_seen)) last_seen_at,
           (SELECT at FROM payload_observations WHERE id=p.deleted) deleted_at,
           p.complete, p.has_attachments
    FROM current_payloads p;

CREATE VIEW message_revisions AS
    SELECT r.revision_id,r.message_id,o.at observed_at,o.event,o.source,
           CASE WHEN r.block_id IS NOT NULL THEN
               searchcord_payload((SELECT data FROM payload_blocks WHERE id=r.block_id),
                                  r.slot,r.message_id) END payload
    FROM revision_payloads r JOIN payload_observations o ON o.id=r.observation;

CREATE INDEX idx_revisions_message ON revision_payloads(message_id);

CREATE INDEX idx_payload_files ON current_payloads(message_id) WHERE has_attachments=1;

CREATE TRIGGER messages_payload_delete AFTER DELETE ON messages BEGIN
    DELETE FROM current_payloads WHERE message_id=old.id;
    DELETE FROM revision_payloads WHERE message_id=old.id;
    DELETE FROM legacy_message_attachments WHERE message_id=old.id;
END;
