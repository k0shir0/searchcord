//! Collector HTTP boundary. Workers own jobs; requests own validation and presentation.
use crate::{
    PageContext, Result,
    accounts::Accounts,
    analytics, compact,
    discord::{Discord, Request as DiscordRequest},
    discovery::{Discovery, HttpError, http_error},
    dm_cleanup::DmCleanup,
    invites::{Invites, parse_invites},
    media_collection::MediaCollector,
    monitor::Monitors,
    pacing::{Clock, Control, Options},
    profiles::{ProfileError, Profiles},
    scrapes::{Scrapes, new_id, validate_channels},
    writer::Writer,
};
use axum::{
    Router,
    body::{Body, Bytes, to_bytes},
    extract::{Request, State},
    http::{HeaderValue, Method, StatusCode, header, uri::Authority},
    response::{IntoResponse, Response},
};
use futures_core::Stream;
use rusqlite::OptionalExtension;
use searchcord_archive::{Archive, ArchiveError, SearchOptions, media, normalize_filter_id};
use searchcord_viewer::{Validation, assets};
use serde_json::{Value, json};
use std::{
    future::Future,
    net::{IpAddr, SocketAddr},
    path::PathBuf,
    pin::Pin,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    task::{Context, Poll},
    time::Duration,
};
use tokio::sync::{Mutex, broadcast, mpsc};
use tower::ServiceExt;
use tower_http::compression::predicate::Predicate;

struct Boundaries {
    admission: Mutex<()>,
    collection: Mutex<()>,
    archive_clearing: AtomicBool,
    credentials_clearing: AtomicBool,
    closed: AtomicBool,
    instance: String,
    streams: Control,
    compaction: Mutex<Compaction>,
}

#[derive(Default, serde::Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
enum Compaction {
    #[default]
    Idle,
    Running {
        before_bytes: u64,
    },
    Complete {
        before_bytes: u64,
        after_bytes: u64,
        destination: String,
        #[serde(skip)]
        file: PathBuf,
    },
    Failed {
        before_bytes: u64,
        detail: String,
    },
}

pub struct App<C: Clock> {
    pub path: PathBuf,
    pub writer: Writer,
    pub discord: Discord<C>,
    pub profiles: Profiles<C>,
    pub scrapes: Scrapes<C>,
    pub accounts: Accounts,
    pub invites: Invites<C>,
    pub dm: DmCleanup<C>,
    pub monitor: Monitors<C>,
    pub media: MediaCollector,
    clock: Arc<C>,
    boundaries: Arc<Boundaries>,
}
impl<C: Clock> Clone for App<C> {
    fn clone(&self) -> Self {
        Self {
            path: self.path.clone(),
            writer: self.writer.clone(),
            discord: self.discord.clone(),
            profiles: self.profiles.clone(),
            scrapes: self.scrapes.clone(),
            accounts: self.accounts.clone(),
            invites: self.invites.clone(),
            dm: self.dm.clone(),
            monitor: self.monitor.clone(),
            media: self.media.clone(),
            clock: self.clock.clone(),
            boundaries: self.boundaries.clone(),
        }
    }
}
impl<C: Clock> App<C> {
    pub fn instance_id(&self) -> &str {
        &self.boundaries.instance
    }
    /// Constructors recover paused work and never issue upstream requests.
    pub async fn open(
        path: PathBuf,
        client: Discord<C>,
        clock: Arc<C>,
        writer: Writer,
    ) -> Result<Self> {
        let media = MediaCollector::new(path.clone())?;
        Self::open_with_media(path, client, clock, writer, media).await
    }
    /// Open with a configured media collector or a loopback fixture.
    pub async fn open_with_media(
        path: PathBuf,
        client: Discord<C>,
        clock: Arc<C>,
        writer: Writer,
        media: MediaCollector,
    ) -> Result<Self> {
        let mode = writer
            .write(|store| {
                let mode: Option<String> = store
                    .connection()
                    .query_row(
                        "SELECT value FROM settings WHERE key='media_download_mode'",
                        [],
                        |row| row.get(0),
                    )
                    .optional()?
                    .flatten();
                Ok(json!(mode))
            })
            .await?;
        media.set_downloads_enabled(mode != "links_only");
        let profiles = Profiles::new(path.clone(), client.clone()).with_media(media.clone());
        let accounts = Accounts::new(path.clone(), writer.clone());
        Ok(Self {
            scrapes: Scrapes::open(
                path.clone(),
                writer.clone(),
                client.clone(),
                profiles.clone(),
            )
            .await?
            .with_accounts(accounts.clone())
            .with_media(media.clone()),
            accounts: accounts.clone(),
            invites: Invites::open(path.clone(), client.clone(), clock.clone()).await?,
            dm: DmCleanup::new(path.clone(), client.clone(), clock.clone()),
            monitor: Monitors::open(path.clone(), writer.clone(), client.clone(), clock.clone())
                .await?
                .with_accounts(accounts.clone())
                .with_media(media.clone()),
            media,
            path,
            writer,
            discord: client,
            profiles,
            clock,
            boundaries: Arc::new(Boundaries {
                admission: Mutex::new(()),
                collection: Mutex::new(()),
                archive_clearing: AtomicBool::new(false),
                credentials_clearing: AtomicBool::new(false),
                closed: AtomicBool::new(false),
                instance: new_id()?.replace('-', ""),
                streams: Control::default(),
                compaction: Mutex::default(),
            }),
        })
    }
    fn available(&self) -> Result<()> {
        if self.boundaries.archive_clearing.load(Ordering::Acquire) {
            return Err(http_error(
                409,
                "Archive clear is in progress; retry after it finishes",
            ));
        }
        if self.boundaries.closed.load(Ordering::Acquire) {
            return Err(http_error(503, "Collector is shutting down"));
        }
        Ok(())
    }
    fn profile_available(&self) -> Result<()> {
        if self.boundaries.archive_clearing.load(Ordering::Acquire) {
            return Err(http_error(409, "Archive clear is in progress"));
        }
        self.available()
    }
    async fn selected(&self) -> Result<(String, String)> {
        if self.boundaries.credentials_clearing.load(Ordering::Acquire) {
            return Err(http_error(
                409,
                "Credential removal is in progress; retry after it finishes",
            ));
        }
        self.accounts.selected().await
    }
    pub async fn shutdown(&self) -> Result<()> {
        let app = self.clone();
        tokio::spawn(async move {
            let _admission = app.boundaries.admission.lock().await;
            app.boundaries.closed.store(true, Ordering::Release);
            let mut first = None;
            for result in [
                app.scrapes.suspend().await,
                app.monitor.suspend().await,
                app.invites.shutdown(true).await,
                app.dm.shutdown().await,
            ] {
                if let Err(error) = result
                    && first.is_none()
                {
                    first = Some(error);
                }
            }
            app.profiles.stop().await;
            let _collection = app.boundaries.collection.lock().await;
            let _profiles = app.profiles.exclusion().await;
            if let Err(error) = app.writer.barrier().await
                && first.is_none()
            {
                first = Some(error);
            }
            app.boundaries.streams.stop();
            match first {
                Some(error) => Err(error),
                None => Ok(()),
            }
        })
        .await?
    }
    async fn clear(&self, tokens: bool, token_id: Option<String>) -> Result<Value> {
        let app = self.clone();
        tokio::spawn(async move {
            let _admission=app.boundaries.admission.lock().await;
            app.available()?;
            if !tokens && matches!(*app.boundaries.compaction.lock().await, Compaction::Running { .. }) {
                return Err(http_error(409, "Wait for archive compaction to finish before clearing the archive"));
            }
            let active=!app.scrapes.active().await.is_empty() || !app.monitor.status().await["channels"].as_array().is_none_or(Vec::is_empty);
            if active || if tokens {app.dm.has_jobs().await} else {app.dm.has_running().await} {
                return Err(http_error(409,if tokens {"Stop scrapes, DM cleanup and live monitors before removing tokens"} else {"Stop active and paused scrapes, live monitors and DM cleanup before clearing the archive"}));
            }
            let flag=if tokens {&app.boundaries.credentials_clearing} else {&app.boundaries.archive_clearing};
            flag.store(true,Ordering::Release); let _reset=Reset(flag);
            let _collection=app.boundaries.collection.lock().await;
            if tokens {
                if let Some(id)=app.invites.status().await["job"]["id"].as_str() {app.invites.stop(id).await?;}
                app.profiles.stop().await;
                let _profiles=app.profiles.exclusion().await;
                app.accounts.remove(token_id.as_deref()).await
            } else {
                app.profiles.stop().await;
                let _profiles=app.profiles.exclusion().await;
                app.writer.write(|store| {
                    let tx=store.connection_mut().transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
                    if tx.query_row("PRAGMA user_version", [], |r| r.get::<_,i64>(0))? == searchcord_archive::payload::VERSION {
                        tx.execute_batch("DELETE FROM revision_payloads; DELETE FROM current_payloads; DELETE FROM payload_blocks; DELETE FROM payload_observations;")?;
                    } else {
                        tx.execute_batch("DELETE FROM message_revisions; DELETE FROM message_payloads;")?;
                    }
                    for table in ["messages","message_history","author_names","guild_author_names","name_values","stats_counts","scrape_cursors","channel_authors","guild_members","profile_details","profiles","authors","channels","guilds"] {tx.execute(&format!("DELETE FROM {table}"),[])?;}
                    tx.execute("DELETE FROM collection_jobs WHERE kind IN ('scrape','monitor')",[])?;tx.commit()?;Ok(Value::Null)
                }).await.map_err(|_|http_error(503,"Could not clear the archive; retry when storage is available"))?;
                Ok(json!({"ok":true}))
            }
        }).await?
    }
    async fn compaction_status(&self) -> Result<Value> {
        let state = self.boundaries.compaction.lock().await;
        if !matches!(*state, Compaction::Idle) {
            return Ok(serde_json::to_value(&*state)?);
        }
        let path = self.path.clone();
        let (before_bytes, supported) = blocking(move || compact::preview(&path)).await?;
        Ok(json!({"status": "idle", "before_bytes": before_bytes, "supported": supported}))
    }
    async fn start_compaction(&self) -> Result<Value> {
        let _admission = self.boundaries.admission.lock().await;
        self.available()?;
        let mut state = self.boundaries.compaction.lock().await;
        if matches!(*state, Compaction::Running { .. }) {
            return Err(http_error(409, "Archive compaction is already running"));
        }
        let path = self.path.clone();
        let (before_bytes, supported) = blocking(move || compact::preview(&path)).await?;
        if !supported {
            return Err(http_error(
                409,
                "Compaction requires a standard v11 archive",
            ));
        }
        *state = Compaction::Running { before_bytes };
        let path = self.path.clone();
        let boundaries = self.boundaries.clone();
        tokio::spawn(async move {
            let result = blocking(move || {
                let stem = path.file_stem().unwrap_or_default().to_string_lossy();
                let stamp = chrono::Utc::now().format("%Y%m%d-%H%M%S%.3f");
                let destination = path.with_file_name(format!("{stem}-compact-{stamp}.sqlite"));
                let report = compact::copy_with_sizes(&path, &destination)?;
                Ok(Compaction::Complete {
                    before_bytes: report.before_bytes,
                    after_bytes: report.after_bytes,
                    destination: destination.display().to_string(),
                    file: destination,
                })
            })
            .await;
            *boundaries.compaction.lock().await =
                result.unwrap_or_else(|error| Compaction::Failed {
                    before_bytes,
                    detail: error.to_string(),
                });
        });
        Ok(serde_json::to_value(&*state)?)
    }
    async fn archive(&self, id: i64, after: i64, limit: usize) -> Result<Value> {
        if id < 1 {
            return Err(http_error(400, "Invalid message ID"));
        }
        self.writer
            .write(move |store| {
                store
                    .read_message(id, after, limit)?
                    .ok_or_else(|| http_error(404, "Message not archived"))
            })
            .await
    }
    async fn refresh(&self, id: i64) -> Result<Value> {
        self.profile_available()?;
        if id < 1 {
            return Err(http_error(400, "Invalid message ID"));
        }
        let _collection = self.boundaries.collection.lock().await;
        self.profile_available()?;
        let row=self.writer.write(move|store| {
            let row=store.connection().query_row("SELECT channel_id,channel_name,guild_id,guild_name FROM message_records WHERE id=?",[id],|r|Ok(json!([r.get::<_,Option<String>>(0)?,r.get::<_,Option<String>>(1)?,r.get::<_,Option<String>>(2)?,r.get::<_,Option<String>>(3)?]))).optional()?;
            row.ok_or_else(||http_error(404,"Message not archived"))
        }).await?;
        let (_, token) = self.selected().await?;
        let response = self
            .discord
            .request(
                DiscordRequest::new(
                    reqwest::Method::GET,
                    format!(
                        "/channels/{}/messages/{id}",
                        row[0].as_str().unwrap_or("None")
                    ),
                    &token,
                ),
                Options::default(),
            )
            .await?;
        if response.status == 200 {
            let observed_at = crate::storage::now();
            let payload = response.json()?;
            let saved = payload.clone();
            self.writer
                .write(move |store| {
                    store.save_page(
                        &[saved],
                        &PageContext {
                            channel_id: row[0].as_str().unwrap_or("None"),
                            channel_name: row[1].as_str().unwrap_or(""),
                            guild_id: row[2].as_str(),
                            guild_name: row[3].as_str().unwrap_or(""),
                            observed_at: Some(&observed_at),
                            ..Default::default()
                        },
                    )?;
                    Ok(Value::Null)
                })
                .await?;
            self.media.archive_message_media(&[payload], None).await?;
        } else if response.status == 404 && response.json().ok().is_some_and(|v| v["code"] == 10008)
        {
            let accessible = self
                .discord
                .request(
                    DiscordRequest::new(
                        reqwest::Method::GET,
                        format!("/channels/{}", row[0].as_str().unwrap_or("None")),
                        &token,
                    ),
                    Options::default(),
                )
                .await?;
            if accessible.status != 200 {
                return Err(http_error(
                    409,
                    "Channel access could not be confirmed; deletion was not recorded",
                ));
            }
            self.writer
                .write(move |store| {
                    store.mark_deleted(&[id], "upstream_not_found")?;
                    Ok(Value::Null)
                })
                .await?;
        } else {
            return Err(http_error(
                response.status,
                "Could not refresh this message; archived contents were kept",
            ));
        }
        self.archive(id, 0, 100).await
    }
    async fn image(&self, id: i64, index: i64) -> Result<Response> {
        self.profile_available()?;
        let _collection = self.boundaries.collection.lock().await;
        self.profile_available()?;
        let path = self.path.clone();
        let image = blocking(move || analytics::image_lookup(path, id, index)).await?;
        let path = self.path.clone();
        let original = image.url.clone();
        let cached = blocking(move || Ok(media::local_url(&path, &original))).await?;
        if cached != image.url {
            return Ok(redirect(&cached));
        }
        let mut url = image.url;
        let parsed = url::Url::parse(&url).ok();
        let expiry = parsed.as_ref().and_then(|u| {
            u.query_pairs()
                .find(|(k, _)| k == "ex")
                .map(|(_, v)| v.into_owned())
        });
        if expiry.is_some_and(|expiry| {
            u128::from_str_radix(expiry.trim().trim_start_matches('+'), 16)
                .map_or(true, |n| n as f64 <= self.clock.wall() + 60.0)
        }) {
            let (_, token) = self.selected().await?;
            let response = self
                .discord
                .request(
                    DiscordRequest::new(
                        reqwest::Method::GET,
                        format!(
                            "/channels/{}/messages/{id}",
                            image
                                .channel_id
                                .map(|n| n.to_string())
                                .unwrap_or("None".into())
                        ),
                        token,
                    ),
                    Options::default(),
                )
                .await?;
            if response.status != 200 {
                return Err(http_error(404, "Image is no longer available"));
            }
            let original = parsed.as_ref().map(|u| u.path().to_owned());
            url = crate::storage::image_urls(&response.json()?["attachments"])
                .and_then(|urls| {
                    urls.split('\n')
                        .find(|fresh| {
                            url::Url::parse(fresh)
                                .ok()
                                .is_some_and(|u| Some(u.path()) == original.as_deref())
                        })
                        .map(str::to_owned)
                })
                .ok_or_else(|| http_error(404, "Image is no longer available"))?;
        }
        self.media.cache_media(&url, None).await?;
        let path = self.path.clone();
        let cached = blocking(move || Ok(media::local_url(&path, &url))).await?;
        Ok(redirect(&cached))
    }
}
struct Reset<'a>(&'a AtomicBool);
impl Drop for Reset<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}
pub fn router<C: Clock>(app: App<C>) -> Router {
    Router::new().fallback(dispatch::<C>).with_state(app).layer(
        tower_http::compression::CompressionLayer::new()
            .gzip(true)
            .quality(tower_http::CompressionLevel::Precise(5))
            .compress_when(
                tower_http::compression::predicate::DefaultPredicate::new()
                    .and(tower_http::compression::predicate::SizeAbove::new(1024)),
            ),
    )
}
fn json_response(status: u16, value: Value) -> Response {
    (
        StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
        axum::Json(value),
    )
        .into_response()
}
fn profile_state(state: impl serde::Serialize) -> Result<Value> {
    let mut value = serde_json::to_value(state)?;
    if value["wait_seconds"].as_f64() == Some(0.0) {
        value["wait_seconds"] = json!(0);
    }
    Ok(value)
}
fn redirect(url: &str) -> Response {
    let mut response = Response::new(Body::empty());
    *response.status_mut() = StatusCode::FOUND;
    if let Ok(value) = url.parse() {
        response.headers_mut().insert(header::LOCATION, value);
    }
    response
}
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
    tokio::task::spawn_blocking(f).await?
}
#[derive(Debug)]
struct ApiError {
    status: u16,
    body: Value,
}
impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "HTTP {}", self.status)
    }
}
impl std::error::Error for ApiError {}
fn invalid(errors: Vec<Value>) -> Box<dyn std::error::Error + Send + Sync> {
    Box::new(ApiError {
        status: 422,
        body: json!({"detail":errors}),
    })
}
fn error(error: Box<dyn std::error::Error + Send + Sync>) -> Response {
    if let Some(e) = error.downcast_ref::<ApiError>() {
        return json_response(e.status, e.body.clone());
    }
    if let Some(e) = error.downcast_ref::<HttpError>() {
        return json_response(e.status, json!({"detail":e.detail}));
    }
    if let Some(e) = error.downcast_ref::<ArchiveError>() {
        return json_response(e.status, json!({"detail":e.detail}));
    }
    if let Some(e) = error.downcast_ref::<ProfileError>() {
        return json_response(e.status, json!({"detail":e.detail}));
    }
    (StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error").into_response()
}
struct Model {
    input: Value,
    errors: Vec<Value>,
}
impl Model {
    fn new(input: Value) -> Result<Self> {
        if !input.is_object() {
            return Err(invalid(vec![
                json!({"type":"model_attributes_type","loc":["body"],"msg":"Input should be a valid dictionary or object to extract fields from","input":input}),
            ]));
        }
        Ok(Self {
            input,
            errors: vec![],
        })
    }
    fn field(&mut self, key: &str, required: bool) -> Option<Value> {
        match self.input.get(key) {
            Some(v) => Some(v.clone()),
            None => {
                if required {
                    self.errors.push(json!({"type":"missing","loc":["body",key],"msg":"Field required","input":self.input}));
                }
                None
            }
        }
    }
    fn add(&mut self, key: &str, kind: &str, msg: &str, input: Value, ctx: Option<Value>) {
        let mut e = json!({"type":kind,"loc":["body",key],"msg":msg,"input":input});
        if let Some(ctx) = ctx {
            e["ctx"] = ctx;
        }
        self.errors.push(e);
    }
    fn string(&mut self, key: &str, required: bool) -> Option<String> {
        let value = self.field(key, required)?;
        if !required && value.is_null() {
            return None;
        }
        match value.as_str() {
            Some(s) => Some(s.into()),
            None => {
                self.add(
                    key,
                    "string_type",
                    "Input should be a valid string",
                    value,
                    None,
                );
                None
            }
        }
    }
    fn list(&mut self, key: &str, required: bool) -> Value {
        let Some(value) = self.field(key, required) else {
            return json!([]);
        };
        if value.is_array() {
            value
        } else {
            self.add(
                key,
                "list_type",
                "Input should be a valid list",
                value,
                None,
            );
            json!([])
        }
    }
    fn boolean(&mut self, key: &str, default: bool) -> bool {
        let Some(value) = self.field(key, false) else {
            return default;
        };
        let result = match &value {
            Value::Bool(b) => Some(*b),
            Value::Number(n) if n.as_i64() == Some(0) => Some(false),
            Value::Number(n) if n.as_i64() == Some(1) => Some(true),
            Value::String(s) => match s.to_lowercase().as_str() {
                "true" | "1" | "on" | "yes" | "t" | "y" => Some(true),
                "false" | "0" | "off" | "no" | "f" | "n" => Some(false),
                _ => None,
            },
            _ => None,
        };
        result.unwrap_or_else(|| {
            self.add(
                key,
                if value.is_string() || value.is_number() {
                    "bool_parsing"
                } else {
                    "bool_type"
                },
                if value.is_string() || value.is_number() {
                    "Input should be a valid boolean, unable to interpret input"
                } else {
                    "Input should be a valid boolean"
                },
                value,
                None,
            );
            default
        })
    }
    fn integer(&mut self, key: &str, default: u64) -> u64 {
        let Some(value) = self.field(key, false) else {
            return default;
        };
        let n = match &value {
            Value::Bool(b) => Some(i128::from(*b)),
            Value::Number(n) => n
                .as_i64()
                .map(i128::from)
                .or_else(|| n.as_u64().map(i128::from))
                .or_else(|| {
                    n.as_f64()
                        .filter(|v| v.is_finite() && v.fract() == 0.0)
                        .map(|v| v as i128)
                }),
            Value::String(s) => s.trim().parse::<i128>().ok().or_else(|| {
                s.trim()
                    .parse::<f64>()
                    .ok()
                    .filter(|v| v.is_finite() && v.fract() == 0.0 && !s.contains(['e', 'E']))
                    .map(|v| v as i128)
            }),
            _ => None,
        };
        match n {
            Some(n) if n >= 0 => u64::try_from(n).unwrap_or(u64::MAX),
            Some(_) => {
                self.add(
                    key,
                    "greater_than_equal",
                    "Input should be greater than or equal to 0",
                    value,
                    Some(json!({"ge":0})),
                );
                default
            }
            None => {
                let (kind, msg) = if value.is_string() {
                    (
                        "int_parsing",
                        "Input should be a valid integer, unable to parse string as an integer",
                    )
                } else if value.is_f64() {
                    (
                        "int_from_float",
                        "Input should be a valid integer, got a number with a fractional part",
                    )
                } else {
                    ("int_type", "Input should be a valid integer")
                };
                self.add(key, kind, msg, value, None);
                default
            }
        }
    }
    fn finish(self) -> Result<()> {
        if self.errors.is_empty() {
            Ok(())
        } else {
            Err(invalid(self.errors))
        }
    }
}
async fn body(request: Request) -> Result<Model> {
    let json_content = request
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .is_some_and(|value| value.trim().eq_ignore_ascii_case("application/json"));
    if !json_content {
        return Err(http_error(
            415,
            "JSON requests require Content-Type: application/json",
        ));
    }
    let raw = to_bytes(request.into_body(), usize::MAX).await?;
    if raw.is_empty() {
        return Err(invalid(vec![
            json!({"type":"missing","loc":["body"],"msg":"Field required","input":null}),
        ]));
    }
    let input=serde_json::from_slice(&raw).map_err(|e|invalid(vec![json!({"type":"json_invalid","loc":["body",e.column().saturating_sub(1)],"msg":"JSON decode error","input":{},"ctx":{"error":"Expecting value"}})]))?;
    Model::new(input)
}
fn valid(v: &Validation) -> Result<()> {
    if v.errors.is_empty() {
        Ok(())
    } else {
        Err(invalid(v.errors.clone()))
    }
}
fn path_number(value: &str, key: &str) -> Result<i64> {
    value.trim().parse().map_err(|_|invalid(vec![json!({"type":"int_parsing","loc":["path",key],"msg":"Input should be a valid integer, unable to parse string as an integer","input":value})]))
}
fn one<'a>(path: &'a str, prefix: &str, suffix: &str) -> Option<&'a str> {
    let value = path.strip_prefix(prefix)?.strip_suffix(suffix)?;
    (!value.is_empty() && !value.contains('/')).then_some(value)
}
fn api_method(path: &str) -> Option<&'static str> {
    Some(match path {
        "/api/health"
        | "/api/token/validate"
        | "/api/guilds"
        | "/api/dms"
        | "/api/scrape/active"
        | "/api/live/status"
        | "/api/live/events"
        | "/api/export/participants"
        | "/api/search"
        | "/api/search/count"
        | "/api/stats"
        | "/api/stats/contributors"
        | "/api/stats/servers"
        | "/api/search/filters"
        | "/api/search/authors"
        | "/api/invites/status" => "GET",
        "/api/settings"
        | "/api/settings/media"
        | "/api/settings/compact"
        | "/api/profile-backfill" => "GET,POST",
        "/api/settings/tokens" | "/api/messages" => "DELETE",
        "/api/database/reveal"
        | "/api/scrape/start"
        | "/api/dm-clear/start"
        | "/api/live/start"
        | "/api/live/stop"
        | "/api/export/chatml"
        | "/api/invites/start"
        | "/api/profile-backfill/stop" => "POST",
        _ if one(path, "/api/guilds/", "/members").is_some() => "GET,POST",
        _ if one(path, "/api/guilds/", "/channels").is_some()
            || one(path, "/api/scrape/progress/", "").is_some()
            || one(path, "/api/dm-clear/progress/", "").is_some()
            || one(path, "/api/media/", "").is_some()
            || one(path, "/api/profiles/", "/servers").is_some()
            || one(path, "/api/profiles/", "").is_some()
            || one(path, "/api/messages/", "/archive").is_some()
            || path
                .strip_prefix("/api/images/")
                .is_some_and(|s| s.split('/').count() == 2) =>
        {
            "GET"
        }
        _ if ["append", "pause", "resume", "stop"]
            .iter()
            .any(|s| one(path, "/api/scrape/", &format!("/{s}")).is_some())
            || one(path, "/api/dm-clear/", "/stop").is_some()
            || ["fetch", "refresh"]
                .iter()
                .any(|s| one(path, "/api/profiles/", &format!("/{s}")).is_some())
            || one(path, "/api/messages/", "/refresh").is_some()
            || ["stop", "resume", "dismiss"]
                .iter()
                .any(|s| one(path, "/api/invites/", &format!("/{s}")).is_some()) =>
        {
            "POST"
        }
        _ => return None,
    })
}

async fn api<C: Clock>(
    app: &App<C>,
    path: &str,
    query: &str,
    request: Request,
) -> Result<Response> {
    let method = request.method().clone();
    let mut v = Validation::new(query);
    let result = match path {
        "/api/health" => {
            let mut r = (
                StatusCode::OK,
                [(header::CONTENT_TYPE, "text/plain; charset=utf-8")],
                "searchcord-ready",
            )
                .into_response();
            r.headers_mut()
                .insert("x-searchcord-instance", app.boundaries.instance.parse()?);
            return Ok(r);
        }
        "/api/token/validate" => match app.selected().await {
            Ok((_, token)) => Discovery::new(app.discord.clone()).validate(&token).await?,
            Err(_) => json!({"valid":false}),
        },
        "/api/guilds" => {
            let (_, token) = app.selected().await?;
            Discovery::new(app.discord.clone()).guilds(&token).await?
        }
        "/api/dms" => {
            let (_, token) = app.selected().await?;
            Discovery::new(app.discord.clone()).dms(&token).await?
        }
        "/api/settings/media" if method == Method::GET => {
            let locked = app.media.downloads_locked()?;
            let mode = if locked || !app.media.downloads_enabled() {
                "links_only"
            } else {
                "download"
            };
            json!({"mode":mode,"locked":locked})
        }
        "/api/settings/media" => {
            let mut input = body(request).await?;
            let mode = input.string("mode", true);
            input.finish()?;
            let (mode, enabled) = match mode.as_deref() {
                Some("download") => ("download", true),
                Some("links_only") => ("links_only", false),
                _ => return Err(http_error(400, "Choose download or links only")),
            };
            let _admission = app.boundaries.admission.lock().await;
            app.available()?;
            if app.media.downloads_locked()? {
                return Err(http_error(
                    409,
                    "Media downloads are disabled for this launch",
                ));
            }
            let media = app.media.clone();
            app.writer
                .write(move |store| {
                    store.connection().execute(
                        "INSERT OR REPLACE INTO settings (key, value) VALUES ('media_download_mode', ?)",
                        [mode],
                    )?;
                    media.set_downloads_enabled(enabled);
                    Ok(json!({"mode":mode,"locked":false}))
                })
                .await?
        }
        "/api/database/reveal" => {
            // Dispatch already verifies the request origin against the collector host.
            if !request.headers().contains_key(header::ORIGIN)
                || !request
                    .extensions()
                    .get::<SocketAddr>()
                    .is_some_and(|listener| listener.ip().is_loopback())
            {
                return Err(http_error(
                    403,
                    "Open Settings in the local collector to show the database.",
                ));
            }
            let mut input = body(request).await?;
            let copy = input.string("copy", false);
            input.finish()?;
            let file = if let Some(copy) = copy {
                match &*app.boundaries.compaction.lock().await {
                    Compaction::Complete {
                        destination, file, ..
                    } if *destination == copy => file.clone(),
                    _ => {
                        return Err(http_error(
                            409,
                            "Reopen the comparison to refresh the saved copy.",
                        ));
                    }
                }
            } else {
                app.path.clone()
            };
            blocking(move || {
                if !file.is_file() || !crate::desktop::reveal_database(&file) {
                    return Err(http_error(500, "Could not open the database folder."));
                }
                Ok(json!({"ok": true}))
            })
            .await?
        }
        "/api/settings/compact" if method == Method::GET => app.compaction_status().await?,
        "/api/settings/compact" => {
            let mut input = body(request).await?;
            let confirmed = input.boolean("confirm", false);
            input.finish()?;
            if !confirmed {
                return Err(http_error(400, "Confirm creating a compact copy"));
            }
            return Ok(json_response(202, app.start_compaction().await?));
        }
        "/api/settings" if method == Method::GET => app.accounts.settings().await?,
        "/api/settings" => {
            let mut m = body(request).await?;
            let token = m.string("token", false);
            let label = m.string("token_label", false);
            let id = m.string("active_token_id", false);
            m.finish()?;
            let _admission = app.boundaries.admission.lock().await;
            app.accounts
                .update(json!({"token":token,"token_label":label,"active_token_id":id}))
                .await?
        }
        "/api/settings/tokens" | "/api/messages" => {
            let confirm = v.boolean("confirm");
            valid(&v)?;
            let tokens = path.ends_with("tokens");
            let token_id = if tokens { v.string("token_id") } else { None };
            if !confirm {
                return Err(http_error(
                    400,
                    if token_id.is_some() {
                        "Confirm removal of the saved token"
                    } else if tokens {
                        "Confirm removal of all saved tokens"
                    } else {
                        "Confirm removal of all archived messages, profiles and revisions. Cached media is kept."
                    },
                ));
            }
            app.clear(tokens, token_id).await?
        }
        "/api/search" | "/api/search/count" => {
            let options = SearchOptions {
                stable: v.boolean("stable"),
                max_id: v.number("max_id", None, 0, i64::MAX),
                q: v.text("q", 200),
                guild_id: v.string("guild_id"),
                channel_id: v.string("channel_id"),
                author_id: v.string("author_id"),
                date_from: v.string("date_from"),
                date_to: v.string("date_to"),
                ..Default::default()
            };
            if path == "/api/search/count" {
                let before = v.number("before", None, 1, i64::MAX);
                valid(&v)?;
                let path = app.path.clone();
                let options = SearchOptions { before, ..options };
                let total =
                    searchcord_viewer::archive_read(Archive::new(path, false), move |archive| {
                        archive.search_count(&options)
                    })
                    .await??;
                let result = json!({"total":total});
                return Ok(json_response(200, result));
            }
            let page = v.number("page", Some(1), 1, i64::MAX).unwrap_or(1);
            let limit = v.number("limit", Some(50), 1, 100).unwrap_or(50);
            let cursor = v.boolean("cursor");
            let scan = v.boolean("scan");
            let before = v.number("before", None, 1, i64::MAX);
            let mut offset = v.number("offset", None, 0, i64::MAX);
            valid(&v)?;
            if options.stable && !cursor && offset.is_none() && page > 1 {
                offset = Some(
                    (page - 1)
                        .checked_mul(limit)
                        .ok_or_else(|| http_error(422, "Search page offset is too large"))?,
                );
            }
            let options = SearchOptions {
                limit: limit as usize,
                before,
                offset,
                scan,
                refresh_images: true,
                ..options
            };
            let path = app.path.clone();
            if cursor || offset.is_some() || options.stable {
                let mut result =
                    searchcord_viewer::archive_read(Archive::new(path, false), move |archive| {
                        archive.search(&options)
                    })
                    .await??;
                result["total"] = Value::Null;
                result["pages"] = Value::Null;
                result["page"] = json!(page);
                result["limit"] = json!(limit);
                result
            } else {
                blocking(move || analytics::counted_search(path, &options, page)).await?
            }
        }
        "/api/stats" => {
            let days = v.number("days", Some(90), 0, 3650).unwrap_or(90);
            valid(&v)?;
            let guild_id = normalize_filter_id(v.string("guild_id").as_deref())?;
            let path = app.path.clone();
            blocking(move || match guild_id {
                Some(id) => analytics::server_stats(path, days, &id),
                None => analytics::stats(path, days),
            })
            .await?
        }
        "/api/stats/contributors" | "/api/stats/servers" => {
            let offset = v.number("offset", Some(0), 0, i64::MAX).unwrap_or(0);
            let limit = v.number("limit", Some(50), 1, 100).unwrap_or(50);
            let q = v.text("q", 100);
            let servers = path == "/api/stats/servers";
            let include_empty = servers && v.boolean("include_empty");
            valid(&v)?;
            let guild_id = if servers {
                None
            } else {
                normalize_filter_id(v.string("guild_id").as_deref())?
            };
            let path = app.path.clone();
            blocking(move || {
                if servers {
                    analytics::ranked_servers(path, offset, limit, &q, include_empty)
                } else if let Some(id) = guild_id {
                    analytics::server_contributors(path, &id, offset, limit, &q)
                } else {
                    analytics::contributors(path, offset, limit, &q)
                }
            })
            .await?
        }
        "/api/search/filters" => {
            let include = if v.string("include_users").is_some() {
                v.boolean("include_users")
            } else {
                true
            };
            valid(&v)?;
            let path = app.path.clone();
            blocking(move || analytics::search_filters(path, include)).await?
        }
        "/api/search/authors" => {
            let q = v.string("q").unwrap_or_default();
            let path = app.path.clone();
            blocking(move || analytics::search_authors(path, &q)).await?
        }
        "/api/export/participants" => {
            let cid=v.string("channel_id").ok_or_else(||invalid(vec![json!({"type":"missing","loc":["query","channel_id"],"msg":"Field required","input":null})]))?;
            let path = app.path.clone();
            blocking(move || analytics::participants(path, &cid)).await?
        }
        "/api/export/chatml" => {
            let mut m = body(request).await?;
            let cid = m.string("channel_id", true).unwrap_or_default();
            let target = m.string("target_id", true).unwrap_or_default();
            let other = m.string("other_name", false);
            let system = m.string("system_prompt", false);
            m.finish()?;
            let path = app.path.clone();
            let export = blocking(move || {
                analytics::prepare_chatml(
                    path,
                    &analytics::ChatMLExportRequest {
                        channel_id: cid,
                        target_id: target,
                        other_name: other,
                        system_prompt: system,
                    },
                )
            })
            .await?;
            let name = format!(
                "attachment; filename=\"chatml_{}.jsonl\"",
                export.channel_id
            );
            let mut r = Response::new(chatml_body(app.boundaries.streams.clone(), move |emit| {
                export.stream(emit)
            }));
            r.headers_mut()
                .insert(header::CONTENT_TYPE, "application/x-ndjson".parse()?);
            r.headers_mut()
                .insert(header::CONTENT_DISPOSITION, name.parse()?);
            return Ok(r);
        }
        "/api/profile-backfill" if method == Method::GET => profile_state(app.profiles.state())?,
        "/api/profile-backfill" => {
            let stale = v.boolean("refresh_stale");
            valid(&v)?;
            app.profile_available()?;
            let _collection = app.boundaries.collection.lock().await;
            app.profile_available()?;
            if app.profiles.state().running {
                return Err(http_error(409, "Profile collection is already running."));
            }
            let (_, token) = app.selected().await?;
            profile_state(app.profiles.start(&token, stale).await?)?
        }
        "/api/profile-backfill/stop" => profile_state(app.profiles.stop().await)?,
        "/api/scrape/active" => json!(app.scrapes.active().await),
        "/api/scrape/start" => {
            let mut m = body(request).await?;
            let channels = m.list("channels", true);
            let limit = m.integer("limit", 0);
            let harvest = m.boolean("harvest_profiles", false);
            let fast_pacing = m.boolean("fast_pacing", false);
            m.finish()?;
            validate_channels(&channels)?;
            let _admission = app.boundaries.admission.lock().await;
            app.available()?;
            let (id, token) = app.selected().await?;
            json!({"job_id":app.scrapes.start_with_pacing(channels,limit,harvest,fast_pacing,id,token).await?})
        }
        "/api/dm-clear/start" => {
            let mut m = body(request).await?;
            let cid = m.string("channel_id", true).unwrap_or_default();
            if m.errors.is_empty()
                && (cid.is_empty() || cid.len() > 19 || !cid.bytes().all(|b| b.is_ascii_digit()))
            {
                m.add(
                    "channel_id",
                    "string_pattern_mismatch",
                    "String should match pattern '^[0-9]{1,19}$'",
                    json!(cid),
                    Some(json!({"pattern":"^[0-9]{1,19}$"})),
                );
            }
            m.finish()?;
            let _admission = app.boundaries.admission.lock().await;
            app.available()?;
            match app.selected().await {
                Ok((_, token)) => app.dm.start(&cid, token).await?,
                Err(error) => {
                    let message = error.downcast_ref::<HttpError>().map(|e|format!("{}: {}",e.status,e.detail)).unwrap_or_else(||"Deletion stopped after an unexpected response; check Discord before retrying.".into());
                    app.dm.start_error(&cid, message).await?
                }
            }
        }
        "/api/live/status" => app.monitor.status().await,
        "/api/live/start" => {
            let mut m = body(request).await?;
            let channels = m.list("channels", true);
            m.finish()?;
            let _admission = app.boundaries.admission.lock().await;
            app.available()?;
            validate_channels(&channels)?;
            let (id, token) = app.selected().await?;
            app.monitor.start(channels, id, token).await?
        }
        "/api/live/stop" => {
            let mut m = body(request).await?;
            let ids = m.list("channel_ids", false);
            m.finish()?;
            let selected: Vec<String> = ids
                .as_array()
                .unwrap()
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect();
            if ids.as_array().unwrap().is_empty() {
                app.monitor.stop(vec![]).await?
            } else {
                if !selected.is_empty() {
                    app.monitor.stop(selected).await?;
                }
                json!({"stopped":ids})
            }
        }
        "/api/live/events" => {
            let (initial, events) = app.monitor.subscribe().await;
            return Ok(sse(
                initial,
                events,
                20,
                EventStream::Live,
                app.boundaries.streams.clone(),
            ));
        }
        "/api/invites/status" => app.invites.status().await,
        "/api/invites/start" => {
            let mut m = body(request).await?;
            let text = m.string("invites", true).unwrap_or_default();
            if m.errors.is_empty() && text.is_empty() {
                m.add(
                    "invites",
                    "string_too_short",
                    "String should have at least 1 character",
                    json!(text),
                    Some(json!({"min_length":1})),
                );
            }
            if text.chars().count() > 50000 {
                m.add(
                    "invites",
                    "string_too_long",
                    "String should have at most 50000 characters",
                    json!(text),
                    Some(json!({"max_length":50000})),
                );
            }
            m.finish()?;
            if app.invites.status().await["job"]["running"] == true {
                return Err(http_error(409, "An invite queue is already running."));
            }
            parse_invites(&text)?;
            let _admission = app.boundaries.admission.lock().await;
            let (id, token) = app.selected().await?;
            app.invites.start(&text, Some(id), token).await?
        }
        _ if one(path, "/api/guilds/", "/members").is_some() => {
            let guild = one(path, "/api/guilds/", "/members").unwrap();
            if method == Method::GET {
                crate::members::list(&app.writer, guild).await?
            } else {
                let _collection = app.boundaries.collection.lock().await;
                app.available()?;
                let (_, token) = app.selected().await?;
                crate::members::index(&app.discord, &app.writer, guild, &token).await?
            }
        }
        _ if one(path, "/api/guilds/", "/channels").is_some() => {
            let include = v.boolean("include_threads");
            valid(&v)?;
            let (_, token) = app.selected().await?;
            Discovery::new(app.discord.clone())
                .channels(
                    one(path, "/api/guilds/", "/channels").unwrap(),
                    &token,
                    include,
                )
                .await?
        }
        _ if one(path, "/api/profiles/", "/servers").is_some() => {
            let uid = one(path, "/api/profiles/", "/servers").unwrap().to_owned();
            let q = v.text("q", 100);
            let offset = v.number("offset", Some(0), 0, i64::MAX).unwrap_or(0);
            let limit = v.number("limit", Some(30), 1, 100).unwrap_or(30);
            valid(&v)?;
            let path = app.path.clone();
            blocking(move || {
                Ok(Archive::new(path, false).profile_servers(
                    &uid,
                    &q,
                    offset as usize,
                    limit as usize,
                )?)
            })
            .await?
        }
        _ if one(path, "/api/profiles/", "").is_some() => {
            let uid = one(path, "/api/profiles/", "").unwrap().to_owned();
            let path = app.path.clone();
            blocking(move || Ok(Archive::new(path, false).profile(&uid)?)).await?
        }
        _ if one(path, "/api/profiles/", "/fetch")
            .or_else(|| one(path, "/api/profiles/", "/refresh"))
            .is_some() =>
        {
            let uid = one(path, "/api/profiles/", "/fetch")
                .or_else(|| one(path, "/api/profiles/", "/refresh"))
                .unwrap()
                .to_owned();
            app.profile_available()?;
            let _collection = app.boundaries.collection.lock().await;
            app.profile_available()?;
            let path = app.path.clone();
            let uid_read = uid.clone();
            blocking(move || Ok(Archive::new(path, false).profile(&uid_read)?)).await?;
            let (_, token) = app.selected().await?;
            app.profiles.fetch(&uid, &token, Control::default()).await?;
            let path = app.path.clone();
            blocking(move || Ok(Archive::new(path, false).profile(&uid)?)).await?
        }
        _ if one(path, "/api/messages/", "/archive").is_some() => {
            let id = path_number(
                one(path, "/api/messages/", "/archive").unwrap(),
                "message_id",
            )?;
            let after = v
                .number("after_revision", Some(0), 0, i64::MAX)
                .unwrap_or(0);
            let limit = v.number("limit", Some(100), 1, 100).unwrap_or(100);
            valid(&v)?;
            app.archive(id, after, limit as usize).await?
        }
        _ if one(path, "/api/messages/", "/refresh").is_some() => {
            app.refresh(path_number(
                one(path, "/api/messages/", "/refresh").unwrap(),
                "message_id",
            )?)
            .await?
        }
        _ if path.starts_with("/api/images/") => {
            let values: Vec<_> = path[12..].split('/').collect();
            let id = path_number(values[0], "message_id")?;
            let index = path_number(values[1], "image_index")?;
            return app.image(id, index).await;
        }
        _ if one(path, "/api/scrape/progress/", "").is_some() => {
            let id = one(path, "/api/scrape/progress/", "").unwrap();
            let (snapshot, events) = app.scrapes.subscribe(id).await?;
            let terminal = snapshot["last_event"].clone();
            let mut initial = vec![snapshot];
            if terminal_type(&terminal) {
                initial.push(terminal);
            }
            return Ok(sse(
                initial,
                events,
                25,
                EventStream::Scrape,
                app.boundaries.streams.clone(),
            ));
        }
        _ if one(path, "/api/dm-clear/progress/", "").is_some() => {
            let id = one(path, "/api/dm-clear/progress/", "").unwrap();
            let (state, events) = app.dm.subscribe(id).await?;
            let initial = if state["terminal"].is_object() {
                vec![state["terminal"].clone()]
            } else {
                vec![]
            };
            return Ok(sse(
                initial,
                events,
                25,
                EventStream::DmCleanup,
                app.boundaries.streams.clone(),
            ));
        }
        _ if one(path, "/api/dm-clear/", "/stop").is_some() => {
            app.dm
                .stop(one(path, "/api/dm-clear/", "/stop").unwrap())
                .await?
        }
        _ if one(path, "/api/invites/", "/dismiss").is_some() => {
            let mut m = body(request).await?;
            let code = m.string("code", true).unwrap_or_default();
            m.finish()?;
            app.invites
                .dismiss_result(one(path, "/api/invites/", "/dismiss").unwrap(), &code)
                .await?
        }
        _ if one(path, "/api/invites/", "/stop").is_some() => {
            app.invites
                .stop(one(path, "/api/invites/", "/stop").unwrap())
                .await?
        }
        _ if one(path, "/api/invites/", "/resume").is_some() => {
            let (id, token) = app.selected().await?;
            app.invites
                .resume(
                    one(path, "/api/invites/", "/resume").unwrap(),
                    Some(id),
                    token,
                )
                .await?
        }
        _ if one(path, "/api/scrape/", "/append").is_some() => {
            let mut m = body(request).await?;
            let channels = m.list("channels", true);
            m.finish()?;
            let _admission = app.boundaries.admission.lock().await;
            app.available()?;
            let (account, _) = app.selected().await?;
            app.scrapes
                .append(
                    one(path, "/api/scrape/", "/append").unwrap(),
                    &account,
                    channels,
                )
                .await?
        }
        _ if one(path, "/api/scrape/", "/pause").is_some() => {
            app.scrapes
                .pause(one(path, "/api/scrape/", "/pause").unwrap())
                .await?
        }
        _ if one(path, "/api/scrape/", "/stop").is_some() => {
            app.scrapes
                .stop(one(path, "/api/scrape/", "/stop").unwrap())
                .await?
        }
        _ if one(path, "/api/scrape/", "/resume").is_some() => {
            let (id, token) = app.selected().await?;
            app.scrapes
                .resume(one(path, "/api/scrape/", "/resume").unwrap(), &id, token)
                .await?
        }
        _ => return Err(http_error(404, "Not Found")),
    };
    Ok(json_response(200, result))
}
fn chatml_body(
    control: Control,
    produce: impl FnOnce(&mut dyn FnMut(String) -> Result<()>) -> Result<()> + Send + 'static,
) -> Body {
    let (tx, rx) = mpsc::channel(8);
    tokio::task::spawn_blocking(move || {
        if let Err(error) = produce(&mut |line| {
            tx.blocking_send(Ok(Bytes::from(line)))
                .map_err(|_| "Export receiver disconnected".into())
        }) {
            drop(tx.blocking_send(Err(std::io::Error::other(error))));
        }
    });
    Body::from_stream(ReceiverStream::new(rx, control, StreamKind::ChatML))
}

enum StreamKind {
    ChatML,
    Events,
}
struct ReceiverStream {
    kind: StreamKind,
    done: bool,
    receiver: mpsc::Receiver<std::result::Result<Bytes, std::io::Error>>,
    stopped: Pin<Box<dyn Future<Output = ()> + Send>>,
}
impl ReceiverStream {
    fn new(
        receiver: mpsc::Receiver<std::result::Result<Bytes, std::io::Error>>,
        control: Control,
        kind: StreamKind,
    ) -> Self {
        Self {
            kind,
            done: false,
            receiver,
            stopped: Box::pin(async move { control.stopped().await }),
        }
    }
}
impl Stream for ReceiverStream {
    type Item = std::result::Result<Bytes, std::io::Error>;
    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        if self.done {
            return Poll::Ready(None);
        }
        if self.stopped.as_mut().poll(cx).is_ready() {
            self.done = true;
            self.receiver.close();
            return Poll::Ready(match self.kind {
                StreamKind::ChatML => Some(Err(std::io::Error::new(
                    std::io::ErrorKind::Interrupted,
                    "ChatML export interrupted by shutdown",
                ))),
                StreamKind::Events => None,
            });
        }
        self.receiver.poll_recv(cx)
    }
}
fn terminal_type(v: &Value) -> bool {
    matches!(v["type"].as_str(), Some("complete" | "cancelled" | "error"))
}
enum EventStream {
    Live,
    Scrape,
    DmCleanup,
}

fn sse(
    initial: Vec<Value>,
    mut events: broadcast::Receiver<Value>,
    heartbeat: u64,
    kind: EventStream,
    control: Control,
) -> Response {
    let (tx, rx) = mpsc::channel(8);
    let body_control = control.clone();
    let terminal = !matches!(kind, EventStream::Live);
    tokio::spawn(async move {
        for event in initial {
            let done = terminal && terminal_type(&event);
            if !send_event(&tx, &control, event).await || done {
                return;
            }
        }
        loop {
            let event = tokio::select! {
                _ = control.stopped() => return,
                _ = tx.closed() => return,
                event = tokio::time::timeout(Duration::from_secs(heartbeat), events.recv()) => match event {
                    Ok(Ok(event)) => event,
                    // Scrape progress depends on the previous queue and channel index.
                    // Reconnecting supplies a fresh snapshot before the next event.
                    Ok(Err(broadcast::error::RecvError::Lagged(_))) if !matches!(kind, EventStream::Scrape) => continue,
                    Ok(Err(_)) => return,
                    Err(_) => json!({"type":"ping"}),
                }
            };
            let done = terminal && terminal_type(&event);
            if !send_event(&tx, &control, event).await || done {
                return;
            }
        }
    });
    let mut r = Response::new(Body::from_stream(ReceiverStream::new(
        rx,
        body_control,
        StreamKind::Events,
    )));
    r.headers_mut().insert(
        header::CONTENT_TYPE,
        "text/event-stream; charset=utf-8".parse().unwrap(),
    );
    r.headers_mut()
        .insert(header::CACHE_CONTROL, "no-cache".parse().unwrap());
    r.headers_mut()
        .insert("x-accel-buffering", "no".parse().unwrap());
    r
}
async fn send_event(
    tx: &mpsc::Sender<std::result::Result<Bytes, std::io::Error>>,
    control: &Control,
    event: Value,
) -> bool {
    tokio::select! {biased;_=control.stopped()=>false,result=tx.send(Ok(Bytes::from(format!("data: {event}\n\n"))))=>result.is_ok()}
}

async fn media_response(path: PathBuf, key: String, mut request: Request) -> Result<Response> {
    let file = blocking(move || Ok(media::verified_file(&path, &key)?)).await?;
    request.headers_mut().remove(header::IF_NONE_MATCH);
    request.headers_mut().remove(header::IF_MODIFIED_SINCE);
    let etag = format!("\"{}\"", file.digest);
    if let Some(value) = request
        .headers()
        .get(header::IF_RANGE)
        .and_then(|v| v.to_str().ok())
    {
        if value == etag {
            request.headers_mut().remove(header::IF_RANGE);
        } else if value.starts_with('"') || value.starts_with("W/") {
            request.headers_mut().remove(header::RANGE);
            request.headers_mut().remove(header::IF_RANGE);
        }
    }
    let response = tower_http::services::ServeFile::new(&file.path)
        .oneshot(request)
        .await?;
    let mut response = response.map(Body::new);
    let headers = response.headers_mut();
    headers.insert(header::CONTENT_TYPE, file.content_type.parse()?);
    headers.insert(header::CACHE_CONTROL, "private, no-store".parse()?);
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        "default-src 'none'; sandbox".parse()?,
    );
    headers.insert("x-content-type-options", "nosniff".parse()?);
    if !file.inline {
        headers.insert(
            header::CONTENT_DISPOSITION,
            "attachment; filename=\"attachment\"".parse()?,
        );
    }
    Ok(response)
}
fn asset(path: &str) -> Option<(&'static [u8], &'static str)> {
    Some(match path {
        "/" | "/index.html" => (
            include_bytes!("../../../static/index.html"),
            "text/html; charset=utf-8",
        ),
        "/style.css" => (
            include_bytes!("../../../static/style.css"),
            "text/css; charset=utf-8",
        ),
        "/home.css" => (
            include_bytes!("../../../static/home.css"),
            "text/css; charset=utf-8",
        ),
        "/workspace.css" => (
            include_bytes!("../../../static/workspace.css"),
            "text/css; charset=utf-8",
        ),
        "/bauhaus.css" => (
            include_bytes!("../../../../frontend/bauhaus.css"),
            "text/css; charset=utf-8",
        ),
        "/profile-view.css" => (
            include_bytes!("../../../../frontend/profile-view.css"),
            "text/css; charset=utf-8",
        ),
        "/app.js" => (
            include_bytes!("../../../static/app.js"),
            searchcord_viewer::javascript_type(),
        ),
        "/profiles.js" => (
            include_bytes!("../../../static/profiles.js"),
            searchcord_viewer::javascript_type(),
        ),
        "/stats.js" => (
            include_bytes!("../../../static/stats.js"),
            searchcord_viewer::javascript_type(),
        ),
        "/collection.js" => (
            include_bytes!("../../../static/collection.js"),
            searchcord_viewer::javascript_type(),
        ),
        "/collection-queue.js" => (
            include_bytes!("../../../static/collection-queue.js"),
            searchcord_viewer::javascript_type(),
        ),
        "/profile-view.js" => (
            include_bytes!("../../../../frontend/profile-view.js"),
            searchcord_viewer::javascript_type(),
        ),
        "/search/search-pages.js" => (
            include_bytes!("../../../../frontend/search/search-pages.js"),
            searchcord_viewer::javascript_type(),
        ),
        "/vendor/chart.umd.min.js" => (
            include_bytes!("../../../static/vendor/chart.umd.min.js"),
            searchcord_viewer::javascript_type(),
        ),
        "/vendor/chart.LICENSE.md" => (
            include_bytes!("../../../static/vendor/chart.LICENSE.md"),
            "text/markdown; charset=utf-8",
        ),
        "/brand/searchcord-logo.png" => (
            include_bytes!("../../../static/brand/searchcord-logo.png"),
            "image/png",
        ),
        "/brand/searchcord-logo-dark.png" => (
            include_bytes!("../../../static/brand/searchcord-logo-dark.png"),
            "image/png",
        ),
        "/search/" | "/search/index.html" => (
            include_bytes!("../../../../frontend/search/index.html"),
            "text/html; charset=utf-8",
        ),
        "/search/favicon.png" => (
            include_bytes!("../../../../frontend/search/favicon.png"),
            "image/png",
        ),
        "/search/search.css" => (
            include_bytes!("../../../../frontend/search/search.css"),
            "text/css; charset=utf-8",
        ),
        "/search/search.js" => (
            include_bytes!("../../../../frontend/search/search.js"),
            searchcord_viewer::javascript_type(),
        ),
        "/search/privacy.html" => (
            include_bytes!("../../../../frontend/search/privacy.html"),
            "text/html; charset=utf-8",
        ),
        "/search/privacy.css" => (
            include_bytes!("../../../../frontend/search/privacy.css"),
            "text/css; charset=utf-8",
        ),
        _ => return None,
    })
}
// The collector's existing controls and charts use inline styles.
const COLLECTOR_CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://cdn.discordapp.com https://media.discordapp.net; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";

async fn dispatch<C: Clock>(State(app): State<App<C>>, request: Request) -> Response {
    let path = percent_encoding::percent_decode_str(request.uri().path())
        .decode_utf8_lossy()
        .into_owned();
    let query = request.uri().query().unwrap_or("").to_owned();
    let method = request.method().clone();
    let headers = request.headers().clone();
    let api_request = path.starts_with("/api/");
    let authority = request
        .uri()
        .authority()
        .cloned()
        .or_else(|| headers.get(header::HOST)?.to_str().ok()?.parse().ok());
    let invalid_host = request
        .extensions()
        .get::<SocketAddr>()
        .is_some_and(|listener| {
            listener.ip().is_loopback()
                && !authority.as_ref().is_some_and(|authority| {
                    let host = authority.host().trim_matches(['[', ']']);
                    authority.port_u16().unwrap_or(80) == listener.port()
                        && (host.eq_ignore_ascii_case("localhost")
                            || host.parse::<IpAddr>().is_ok_and(|ip| ip == listener.ip()))
                })
        });
    let foreign_origin = headers.get(header::ORIGIN).is_some_and(|value| {
        let origin = value
            .to_str()
            .ok()
            .and_then(|value| value.strip_prefix("http://"))
            .filter(|value| !value.contains('@'))
            .and_then(|value| value.parse::<Authority>().ok());
        !authority
            .as_ref()
            .zip(origin)
            .is_some_and(|(host, origin)| {
                origin.host().eq_ignore_ascii_case(host.host())
                    && origin.port_u16().unwrap_or(80) == host.port_u16().unwrap_or(80)
            })
    });
    let foreign_site = headers
        .get("sec-fetch-site")
        .is_some_and(|value| value == "cross-site" || value == "same-site");
    let outcome = if invalid_host {
        Err(http_error(403, "Disallowed request host"))
    } else if api_request && (foreign_origin || foreign_site) {
        Err(http_error(403, "Disallowed request origin"))
    } else if api_method(&path)
        .is_some_and(|allowed| allowed.split(',').any(|m| m == method.as_str()))
    {
        if let Some(key) = one(&path, "/api/media/", "") {
            media_response(app.path.clone(), key.into(), request).await
        } else {
            api(&app, &path, &query, request).await
        }
    } else if method != Method::GET && method != Method::HEAD {
        Err(http_error(405, "Method Not Allowed"))
    } else if path == "/search" {
        Ok(redirect("/search/"))
    } else if let Some((bytes, mime)) = asset(&path) {
        Ok(assets::serve(
            bytes,
            mime,
            "/",
            method == Method::HEAD,
            &headers,
        ))
    } else {
        Err(http_error(404, "Not Found"))
    };
    let mut response = outcome.unwrap_or_else(error);
    let headers = response.headers_mut();
    headers
        .entry(header::CONTENT_SECURITY_POLICY)
        .or_insert(HeaderValue::from_static(COLLECTOR_CSP));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        "cross-origin-resource-policy",
        HeaderValue::from_static("same-origin"),
    );
    if api_request {
        headers
            .entry(header::CACHE_CONTROL)
            .or_insert(HeaderValue::from_static("private, no-store"));
    }
    if method == Method::HEAD {
        let (parts, _) = response.into_parts();
        response = Response::from_parts(parts, Body::empty());
    }
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn chatml_fails_after_a_valid_chunk() {
        let body = chatml_body(Control::default(), |emit| {
            emit("{}\n".into())?;
            Err("SQLite read failed".into())
        });
        let mut stream = body.into_data_stream();
        async fn next(
            stream: &mut axum::body::BodyDataStream,
        ) -> Option<std::result::Result<Bytes, axum::Error>> {
            std::future::poll_fn(|cx| Pin::new(&mut *stream).poll_next(cx)).await
        }
        assert_eq!(next(&mut stream).await.unwrap().unwrap(), "{}\n");
        assert!(
            next(&mut stream)
                .await
                .unwrap()
                .unwrap_err()
                .to_string()
                .contains("SQLite read failed")
        );
    }

    #[tokio::test]
    async fn shutdown_interrupts_chatml_and_ends_events_cleanly() {
        let control = Control::default();
        let (_sender, events) = broadcast::channel(1);
        let response = sse(vec![], events, 25, EventStream::Live, control.clone());
        let body = chatml_body(control.clone(), |emit| emit("{}\n".into()));
        control.stop();
        assert!(to_bytes(body, usize::MAX).await.is_err());
        assert!(
            to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn lagged_scrape_progress_closes_before_forwarding_events_from_a_stale_queue() {
        let (sender, events) = broadcast::channel(1);
        sender.send(json!({"type":"channels_appended"})).unwrap();
        sender
            .send(json!({"type":"channel_start","index":2}))
            .unwrap();
        drop(sender);

        let snapshot = json!({"type":"snapshot","index":1});
        let response = sse(
            vec![snapshot.clone()],
            events,
            25,
            EventStream::Scrape,
            Control::default(),
        );
        let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        assert_eq!(body, format!("data: {snapshot}\n\n"));
    }
}
