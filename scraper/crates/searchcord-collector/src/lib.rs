//! Writable collection storage. Network and web frameworks are separate boundaries.
pub mod storage;
pub use storage::{PageContext, Result, Store};
pub mod accounts;
pub mod analytics;
pub mod compact;
pub mod credentials;
mod desktop;
pub mod discord;
pub mod discovery;
pub mod dm_cleanup;
#[cfg(windows)]
mod dpapi;
pub mod http;
pub mod invites;
pub mod media_collection;
mod media_compact;
pub mod members;
pub mod migrations;
pub mod monitor;
pub mod pacing;
pub mod profiles;
pub mod recovery;
pub mod scrapes;
pub mod writer;
