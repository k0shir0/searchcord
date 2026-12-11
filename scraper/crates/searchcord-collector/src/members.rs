//! Profile indexing uses the selected account and the collector's shared request gate.
use crate::{
    Result,
    discord::{Discord, Request},
    discovery::http_error,
    pacing::{Clock, Options},
    storage::{now, observe_nickname},
    writer::Writer,
};
use chrono::DateTime;
use reqwest::Method;
use rusqlite::params;
use serde_json::{Value, json};

const PAGE_SIZE: usize = 1000;

pub async fn index<C: Clock>(
    client: &Discord<C>,
    writer: &Writer,
    guild: &str,
    token: &str,
) -> Result<Value> {
    let guild_id = guild
        .parse::<i64>()
        .ok()
        .filter(|id| *id > 0)
        .ok_or_else(|| http_error(400, "Enter a valid server ID."))?;
    let invalid = || {
        http_error(
            502,
            "Discord returned an incomplete member list. The saved index was kept.",
        )
    };
    let mut members = Vec::new();
    let mut nicknames = Vec::new();
    let mut after = None;
    let mut last_id = 0_i64;
    let mut expected = None;
    loop {
        let mut request = Request::new(
            Method::POST,
            format!("/guilds/{guild}/members-search"),
            token,
        );
        let mut body = json!({"limit": PAGE_SIZE, "sort": 4});
        if let Some(cursor) = after.take() {
            body["after"] = cursor;
        }
        request.json = Some(body);
        let response = client.request(request, Options::default()).await?;
        if response.status != 200 {
            return Err(http_error(
                response.status,
                if response.status == 403 {
                    "Discord denied the member search. The selected account needs Manage Server permission."
                } else {
                    "Discord could not provide the member list. The saved index was kept."
                },
            ));
        }
        let observed_at = now();
        let data = response.json().map_err(|_| invalid())?;
        if data["guild_id"].as_str() != Some(guild) {
            return Err(invalid());
        }
        let total = data["total_result_count"].as_u64().ok_or_else(invalid)?;
        if expected.replace(total).is_some_and(|old| old != total) {
            return Err(invalid());
        }
        let page = data["members"].as_array().ok_or_else(invalid)?;
        if page.len() > PAGE_SIZE || data["page_result_count"].as_u64() != Some(page.len() as u64) {
            return Err(invalid());
        }
        for item in page {
            let member = &item["member"];
            let user = &member["user"];
            let id = user["id"].as_str().ok_or_else(invalid)?;
            let numeric = id
                .parse::<i64>()
                .ok()
                .filter(|n| *n > last_id)
                .ok_or_else(invalid)?;
            let username = user["username"]
                .as_str()
                .filter(|n| !n.is_empty())
                .ok_or_else(invalid)?;
            let joined = member["joined_at"].as_str().ok_or_else(invalid)?;
            let timestamp = DateTime::parse_from_rfc3339(joined)
                .map_err(|_| invalid())?
                .timestamp_millis();
            last_id = numeric;
            after = Some(json!({"user_id":id,"guild_joined_at":timestamp}));
            members.push((
                id.to_owned(),
                username.to_owned(),
                user["global_name"].as_str().map(str::to_owned),
            ));
            if let Some(nickname) = member.get("nick")
                && (nickname.is_string() || nickname.is_null())
            {
                nicknames.push((numeric, nickname.clone(), observed_at.clone()));
            }
        }
        if members.len() as u64 == total {
            break;
        }
        if page.is_empty() || members.len() as u64 > total {
            return Err(invalid());
        }
    }
    let guild = guild.to_owned();
    writer
        .write(move |store| {
            let tx = store.connection_mut().transaction()?;
            tx.execute("DELETE FROM guild_members WHERE guild_id=?", [&guild])?;
            for (id, username, display_name) in &members {
                tx.execute(
                    "INSERT INTO guild_members (guild_id,user_id,username,display_name) VALUES (?,?,?,?)",
                    params![guild, id, username, display_name],
                )?;
            }
            for (id, nickname, observed_at) in nicknames {
                observe_nickname(&tx, guild_id, id, &nickname, &observed_at)?;
            }
            tx.commit()?;
            Ok(json!({"count": members.len()}))
        })
        .await
}

pub async fn list(writer: &Writer, guild: &str) -> Result<Value> {
    if !guild.parse::<i64>().is_ok_and(|id| id > 0) {
        return Err(http_error(400, "Enter a valid server ID."));
    }
    let guild = guild.to_owned();
    writer
        .write(move |store| {
            let mut query = store.connection().prepare(
                "SELECT user_id, username, display_name FROM guild_members
                 WHERE guild_id=? ORDER BY COALESCE(display_name, username) COLLATE NOCASE, user_id",
            )?;
            let members = query
                .query_map([guild], |row| {
                    Ok(json!({
                        "id": row.get::<_, String>(0)?,
                        "username": row.get::<_, String>(1)?,
                        "display_name": row.get::<_, Option<String>>(2)?,
                    }))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(json!({"members":members}))
        })
        .await
}
