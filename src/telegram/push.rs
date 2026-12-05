use super::{bot_token, origin, table, text, Call};
use serde_json::{json, Value};

pub(super) struct Settings {
    enabled: bool,
    channel_id: String,
    enabled_since: i64,
}

impl Settings {
    pub(super) fn public(&self) -> Value {
        json!({ "enabled": self.enabled, "channel_id": self.channel_id })
    }
}

pub(crate) fn initialize(call: &mut Call<'_>) -> Result<(), String> {
    let base = table(call)?;
    call("db.execute", &json!({
        "sql": format!("CREATE TABLE IF NOT EXISTS {base}_push (id TINYINT UNSIGNED PRIMARY KEY, enabled TINYINT UNSIGNED NOT NULL DEFAULT 0, channel_id VARCHAR(20) NOT NULL DEFAULT '', enabled_since BIGINT NOT NULL DEFAULT 0) ENGINE=InnoDB")
    }))?;
    call("db.execute", &json!({
        "sql": format!("INSERT IGNORE INTO {base}_push (id) VALUES (1)")
    }))?;
    call("db.execute", &json!({
        "sql": format!("CREATE TABLE IF NOT EXISTS {base}_push_receipts (post_id BIGINT UNSIGNED PRIMARY KEY) ENGINE=InnoDB")
    }))?;
    Ok(())
}

pub(super) fn settings(call: &mut Call<'_>) -> Result<Settings, String> {
    let base = table(call)?;
    let rows = call("db.query", &json!({
        "sql": format!("SELECT enabled,channel_id,enabled_since FROM {base}_push WHERE id=1")
    }))?;
    let row = rows.get(0).ok_or("Telegram 推送设置尚未初始化")?;
    Ok(Settings {
        enabled: row["enabled"].as_u64() == Some(1),
        channel_id: text(&row["channel_id"]).to_owned(),
        enabled_since: row["enabled_since"].as_i64().unwrap_or(0),
    })
}

fn valid_channel(channel: &str) -> bool {
    channel.strip_prefix("-100").is_some_and(|id| !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit()))
        && channel.parse::<i64>().is_ok()
}

fn valid_token(token: &str) -> bool {
    token.split_once(':').is_some_and(|(id, secret)| {
        !id.is_empty() && id.bytes().all(|c| c.is_ascii_digit())
            && !secret.is_empty()
            && secret.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
    })
}

pub(super) fn save(input: &Value, call: &mut Call<'_>) -> Result<Value, String> {
    let raw = input.pointer("/params/config").and_then(Value::as_str).ok_or("缺少推送设置")?;
    if raw.len() > 1024 {
        return Err("推送设置过大".into());
    }
    let config: Value = serde_json::from_str(raw).map_err(|_| "推送设置格式错误")?;
    let enabled = config["enabled"].as_bool().ok_or("推送开关无效")?;
    let channel = config["channel_id"].as_str().ok_or("缺少频道 ID")?.trim();
    if (enabled || !channel.is_empty()) && !valid_channel(channel) {
        return Err("请输入以 -100 开头的数字频道 ID".into());
    }
    if enabled && !valid_token(&bot_token(call)?) {
        return Err("请先配置原生 Telegram Bot Token".into());
    }
    let base = table(call)?;
    let enabled_value = u8::from(enabled);
    call("db.execute", &json!({
        "sql": format!("UPDATE {base}_push SET enabled_since=CASE WHEN enabled<>? OR channel_id<>? THEN UNIX_TIMESTAMP() ELSE enabled_since END, enabled=?, channel_id=? WHERE id=1"),
        "params": [enabled_value, channel, enabled_value, channel]
    }))?;
    Ok(json!({ "push": settings(call)?.public() }))
}

fn html(value: &str, limit: usize) -> String {
    let mut escaped = String::new();
    let normalized = value.split_whitespace().collect::<Vec<_>>().join(" ");
    for ch in normalized.chars().take(limit) {
        match ch {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            ch if !ch.is_control() => escaped.push(ch),
            _ => {}
        }
    }
    escaped
}

fn message(post: &Value, nickname: &str, url: &str, channel: &str) -> Value {
    let author = html(nickname, 128);
    let author = if author.is_empty() { "有用户" } else { &author };
    let (body, button) = if post["kind"] == "redbag" {
        (format!("{author}发了一个红包，快来抢啊"), "🧧 开红包")
    } else {
        // Both host presentation APIs may supply a body summary in title_text.
        let title = if text(&post["title"]).trim().is_empty() { String::new() } else { html(text(&post["title_text"]), 1024) };
        let body = if title.is_empty() {
            let kind = match text(&post["kind"]) {
                "words" => "动态",
                "music" => "音乐",
                "video" => "视频",
                _ => "内容",
            };
            format!("{author}发表了新{kind}")
        } else {
            format!("<b>{title}</b>\n- by {author}")
        };
        (body, "👉 去看看")
    };
    json!({
        "chat_id": channel,
        "text": format!("新内容提醒\n\n{body}"),
        "parse_mode": "HTML",
        "link_preview_options": { "is_disabled": true },
        "reply_markup": { "inline_keyboard": [[{ "text": button, "url": url }]] }
    })
}

pub(crate) fn published(input: &Value, mut call: impl FnMut(&str, &Value) -> Result<Value, String>) -> Result<Value, String> {
    let Some(post_id) = input.pointer("/payload/post_id").and_then(Value::as_u64).filter(|id| *id > 0) else {
        return Ok(Value::Null);
    };
    let cfg = settings(&mut call)?;
    if !cfg.enabled || !valid_channel(&cfg.channel_id) {
        return Ok(Value::Null);
    }
    let post = match call("post.get", &json!({ "post_id": post_id })) {
        Ok(post) => post,
        Err(error) if error.starts_with("NOT_FOUND:") => return Ok(Value::Null),
        Err(error) => return Err(error),
    };
    if post["status"] != "publish"
        || text(&post["power"]).split(',').any(|power| power.trim().eq_ignore_ascii_case("private"))
        || !post["published_at"].as_i64().is_some_and(|timestamp| timestamp >= cfg.enabled_since && timestamp > 0)
    {
        return Ok(Value::Null);
    }
    let cards = call("post.present", &json!({ "post_id": post_id, "user_id": 0 }))?;
    let card = &cards["items"][0];
    // Guest presentation omits the status for restricted boards.
    let card_status = text(&card["post_status"]);
    if card["is_private"] == true || (!card_status.is_empty() && card_status != "publish") {
        return Ok(Value::Null);
    }
    let path = text(&post["path"]);
    if !path.starts_with('/') || path.starts_with("//") || path.contains('\\')
        || path.chars().any(|ch| ch.is_whitespace() || ch.is_control())
    {
        return Err(format!("Telegram 推送帖子 {post_id} 的站内链接无效"));
    }
    let url = origin(text(&call("site.info", &json!({}))?["home_url"]))? + path;
    let token = bot_token(&mut call).map_err(|_| "读取 Telegram Bot Token 失败")?;
    if !valid_token(&token) {
        return Err(format!("Telegram 推送帖子 {post_id} 时缺少有效 Bot Token"));
    }
    let base = table(&mut call)?;
    let claim = call("db.execute", &json!({
        "sql": format!("INSERT IGNORE INTO {base}_push_receipts (post_id) SELECT ? FROM {base}_push p JOIN {base} a ON a.id=p.id WHERE p.id=1 AND a.enabled=1 AND p.enabled=1 AND p.channel_id=? AND p.enabled_since=?"),
        "params": [post_id, cfg.channel_id, cfg.enabled_since]
    }))?;
    // A transport error can mean Telegram received the message. Claim once before sending.
    if claim["affected"] != 1 {
        return Ok(Value::Null);
    }
    let payload = message(&post, text(&card["nickname_text"]), &url, &cfg.channel_id);
    let response = call("http.safe_fetch", &json!({
        "url": format!("https://api.telegram.org/bot{token}/sendMessage"),
        "method": "POST",
        "headers": { "Content-Type": "application/json" },
        "body": payload.to_string(),
        "follow_redirects": false,
        "timeout_ms": 5000,
        "max_bytes": 32768
    }));
    let failure = match response {
        Ok(response) => {
            let result: Value = serde_json::from_str(text(&response["body"])).unwrap_or(Value::Null);
            match response["status"].as_u64() {
                Some(200) if result["ok"] == true => None,
                Some(429) => Some("rate_limited"),
                Some(401 | 403) => Some("authorization"),
                _ => Some("telegram_rejected"),
            }
        }
        Err(_) => Some("delivery_unknown"),
    };
    if let Some(category) = failure {
        call("log.write", &json!({
            "level": "warn",
            "message": "Telegram 内容推送失败",
            "extra": { "post_id": post_id, "category": category }
        })).map_err(|_| format!("Telegram 推送帖子 {post_id} 失败（{category}）"))?;
    }
    Ok(Value::Null)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    struct Host {
        config: Value,
        post: Value,
        card: Value,
        receipts: BTreeSet<u64>,
        requests: Vec<Value>,
        errors: Vec<Value>,
        transport_failure: bool,
        config_changed: bool,
    }

    impl Host {
        fn new() -> Self {
            Self {
                config: json!({"enabled": 1, "channel_id": "-100123", "enabled_since": 400}),
                post: json!({
                    "status": "publish", "power": "pay,login", "kind": "article", "title": "题目 <5 & 6>",
                    "title_text": "题目 <5 & 6>", "path": "/article/opaqueId", "published_at": 500, "content": "不要发布正文"
                }),
                card: json!({"post_status":"", "has_access":false, "bbs_access":false, "nickname_text":"A & B"}),
                receipts: BTreeSet::new(),
                requests: Vec::new(),
                errors: Vec::new(),
                transport_failure: false,
                config_changed: false,
            }
        }

        fn call(&mut self, operation: &str, args: &Value) -> Result<Value, String> {
            match operation {
                "db.prefix" => Ok(json!("ls_")),
                "db.query" => {
                    assert!(text(&args["sql"]).contains("FROM ls_usdfan_telegram_push WHERE"));
                    Ok(json!([self.config]))
                }
                "post.get" => Ok(self.post.clone()),
                "post.present" => {
                    assert_eq!(args["user_id"], 0);
                    Ok(json!({"items": [self.card]}))
                }
                "site.info" => Ok(json!({"home_url": "https://forum.example/"})),
                "options.get" => {
                    assert_eq!(args["key"], super::super::TOKEN_KEY);
                    Ok(json!("42:TEST_TOKEN"))
                }
                "db.execute" if text(&args["sql"]).starts_with("INSERT IGNORE") => {
                    assert!(text(&args["sql"]).contains("p.enabled=1 AND p.channel_id=? AND p.enabled_since=?"));
                    assert_eq!(args["params"], json!([9, "-100123", 400]));
                    Ok(json!({"affected": u8::from(!self.config_changed && self.receipts.insert(9))}))
                }
                "db.execute" => {
                    assert!(text(&args["sql"]).starts_with("UPDATE ls_usdfan_telegram_push SET"));
                    self.config["enabled"] = args["params"][2].clone();
                    self.config["channel_id"] = args["params"][3].clone();
                    Ok(json!({"affected": 1}))
                }
                "http.safe_fetch" => {
                    assert_eq!(args["url"], "https://api.telegram.org/bot42:TEST_TOKEN/sendMessage");
                    assert_eq!(args["follow_redirects"], false);
                    self.requests.push(serde_json::from_str(text(&args["body"])).unwrap());
                    if self.transport_failure {
                        return Err("timeout during request for bot42:TEST_TOKEN".into());
                    }
                    Ok(json!({"status": 200, "body": "{\"ok\":true}"}))
                }
                "log.write" => {
                    self.errors.push(args.clone());
                    Ok(Value::Null)
                }
                _ => panic!("unexpected host operation: {operation}"),
            }
        }

        fn publish(&mut self) {
            published(&json!({"payload": {"post_id": 9}}), |op, args| self.call(op, args)).unwrap();
        }
    }

    #[test]
    fn restricted_published_post_has_safe_text_and_an_exact_link_once() {
        let mut host = Host::new();
        host.publish();
        host.publish();
        assert_eq!(host.requests, [json!({
            "chat_id": "-100123",
            "text": "新内容提醒\n\n<b>题目 &lt;5 &amp; 6&gt;</b>\n- by A &amp; B",
            "parse_mode": "HTML",
            "link_preview_options": {"is_disabled": true},
            "reply_markup": {"inline_keyboard": [[{"text":"👉 去看看","url":"https://forum.example/article/opaqueId"}]]}
        })]);
    }

    #[test]
    fn titleless_posts_hide_the_summary_and_red_packets_use_their_own_copy() {
        let mut post = Host::new().post;
        post["title"] = json!("");
        post["title_text"] = json!("不要发布摘要");
        for (kind, label) in [("words", "动态"), ("music", "音乐"), ("video", "视频"), ("voice", "内容")] {
            post["kind"] = json!(kind);
            assert_eq!(message(&post, "作者", "/a", "-1001")["text"], format!("新内容提醒\n\n作者发表了新{label}"));
        }
        post["kind"] = json!("redbag");
        let packet = message(&post, "作者", "/a", "-1001");
        assert_eq!(packet["text"], "新内容提醒\n\n作者发了一个红包，快来抢啊");
        assert_eq!(packet["reply_markup"]["inline_keyboard"][0][0]["text"], "🧧 开红包");
    }

    #[test]
    fn skips_disabled_historical_private_unpublished_and_stale_channel_events() {
        for (field, value) in [("status", json!("private")), ("status", json!("trash")), ("status", json!("pending")),
            ("status", json!("future")), ("power", json!("login,private")), ("published_at", json!(399))] {
            let mut host = Host::new();
            host.post[field] = value;
            host.publish();
            assert!(host.requests.is_empty() && host.receipts.is_empty());
        }
        let mut host = Host::new();
        host.config["enabled"] = json!(0);
        host.publish();
        host.config["enabled"] = json!(1);
        host.config_changed = true;
        host.publish();
        assert!(host.requests.is_empty() && host.receipts.is_empty());
    }

    #[test]
    fn unknown_delivery_is_logged_once_without_the_token() {
        let mut host = Host::new();
        host.transport_failure = true;
        host.publish();
        host.publish();
        assert_eq!(host.requests.len(), 1);
        assert_eq!(host.errors.len(), 1);
        assert_eq!(host.errors[0]["extra"], json!({"post_id": 9, "category": "delivery_unknown"}));
        assert!(!host.errors[0].to_string().contains("TEST_TOKEN"));
    }

    #[test]
    fn push_save_uses_admin_authorization_and_only_updates_push_settings() {
        let mut host = Host::new();
        let input = json!({"params":{"config":"{\"enabled\":true,\"channel_id\":\" -100987 \"}"}});
        let mut admin = input.clone();
        admin["is_admin"] = json!(true);
        admin["from_admin"] = json!(true);
        assert!(super::super::handle("telegram_admin_push_save", &input, |_, _| panic!("unauthorized host call")).is_err());
        let saved = super::super::handle("telegram_admin_push_save", &admin, |op, args| host.call(op, args)).unwrap();
        assert_eq!(saved, json!({"push":{"enabled":true,"channel_id":"-100987"}}));
        admin["params"]["config"] = json!("{\"enabled\":true,\"channel_id\":\"@not-an-id\"}");
        assert!(super::super::handle("telegram_admin_push_save", &admin, |_, _| panic!("invalid config host call")).is_err());
    }
}
