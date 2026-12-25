//! Credential-free archive operations shared by native tools and HTTP adapters.
mod archive;
pub mod codec;
pub mod payload;
pub mod search;
pub use archive::{
    Archive, ArchiveError, ReadSession, SearchOptions, normalize_filter_id, snowflake_day,
};
pub mod media;
mod presentation;
pub use presentation::{image_url, search_label, unicode_digits, user_id};

pub const COLLECTION_SCHEMA_VERSION: i64 = 11;
pub const READABLE_COLLECTION_SCHEMA_VERSIONS: [i64; 4] =
    [9, 10, COLLECTION_SCHEMA_VERSION, payload::VERSION];
