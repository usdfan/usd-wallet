//! Append native link menus only after the host has checked their audience.
use serde_json::{json, Value};

pub const SETTING: &str = "usdfan_enhance_nav_buttons";

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or("").trim()
}

fn escape(value: &str) -> String {
    value.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
        .replace('"', "&quot;").replace('\'', "&#39;")
}

fn valid_link(link: &str) -> bool {
    if link.is_empty() || link.chars().any(|c| c.is_control() || c.is_whitespace() || c == '\\') {
        return false;
    }
    if link.starts_with('/') {
        return !link.starts_with("//");
    }
    let Some(rest) = link.strip_prefix("https://").or_else(|| link.strip_prefix("http://")) else { return false };
    !rest.split(['/', '?', '#']).next().unwrap_or("").is_empty()
}

// The native picker can store either a Remix class or an <i> element.
// Rebuild the element instead of accepting arbitrary HTML in the response.
fn icon(value: &Value) -> String {
    let raw = text(value);
    let classes = raw.strip_prefix("<i class=\"").and_then(|s| s.strip_suffix("\"></i>"))
        .or_else(|| raw.strip_prefix("<i class='").and_then(|s| s.strip_suffix("'></i>")))
        .unwrap_or(raw);
    if !classes.is_empty() && classes.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b' ') {
        format!("<i class=\"remix-icon {}\"></i>", classes)
    } else {
        String::new()
    }
}

pub fn filter(input: &Value, mut call: impl FnMut(&str, &Value) -> Result<Value, String>) -> Value {
    let body = &input["value"];
    if body["code"].as_i64() != Some(1) || !body["data"].is_object() {
        return Value::Null;
    }
    // Unknown response shapes must not overwrite an existing menu.
    if !body["data"]["sns_nav_menu"].is_null() && !body["data"]["sns_nav_menu"].is_array() {
        return Value::Null;
    }
    let Ok(mut settings) = call("options.module.get", &json!({"key": SETTING})) else { return Value::Null };
    // Imported settings can be JSON encoded once more by older installations.
    if let Some(raw) = settings.as_str() {
        settings = serde_json::from_str(raw).unwrap_or(Value::Null);
    }
    let Some(rows) = settings.as_array() else { return Value::Null };
    let rows: Vec<_> = rows.iter().filter(|row| {
        row.is_object() && row["enabled"].as_bool() != Some(false)
            && !text(&row["name"]).is_empty() && valid_link(text(&row["link"]))
    }).collect();
    if rows.is_empty() { return Value::Null; }

    let rules: Vec<_> = rows.iter().map(|row| {
        let power = if text(&row["power"]).is_empty() { "verify" } else { text(&row["power"]) };
        json!({"power": power, "verify_types": row.get("verify_types").cloned().unwrap_or(json!([]))})
    }).collect();
    let user_id = input.pointer("/context/user_id").and_then(Value::as_u64).unwrap_or(0);
    let Ok(allowed) = call("auth.visible", &json!({"user_id": user_id, "rules": rules})) else { return Value::Null };
    let Some(allowed) = allowed.as_array() else { return Value::Null };
    if allowed.len() != rows.len() || allowed.iter().any(|v| !v.is_boolean()) { return Value::Null; }

    let additions: Vec<_> = rows.iter().zip(allowed).filter(|(_, allow)| allow.as_bool() == Some(true))
        .map(|(row, _)| json!({
            "menu_type": "link", "name": escape(text(&row["name"])),
            "desc": escape(text(&row["desc"])), "icon": icon(&row["icon"]),
            "link": text(&row["link"]), "target": row["target"].as_bool().unwrap_or(false)
        })).collect();
    if additions.is_empty() { return Value::Null; }
    let mut result = body.clone();
    if result["data"]["sns_nav_menu"].is_null() {
        result["data"]["sns_nav_menu"] = json!([]);
    }
    result["data"]["sns_nav_menu"].as_array_mut().unwrap().extend(additions);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input() -> Value {
        json!({"user_id": 999, "context": {"user_id": 42}, "value": {
            "code": 1, "msg": "", "request_id": "keep", "data": {
                "sns_nav_menu": [{"menu_type":"latest","menu_key":"native","name":"最新","bbs_ids":"5"}],
                "modules": [{"type":"quick_publish"}]
            }
        }})
    }

    #[test]
    fn delegates_audience_once_and_keeps_native_menu_and_response() {
        let rows = json!([
            {"name":"认证入口", "link":"/verified", "power":"verify", "verify_types":["7"]},
            {"name":"VIP入口", "link":"https://usd.fan/vip", "power":"vip", "target":true},
            {"name":"隐藏", "link":"/hidden", "enabled":false},
            {"name":"坏链接", "link":"javascript:alert(1)"}
        ]);
        for verdict in [json!([false,false]), json!([true,false]), json!([false,true]), json!([true,true])] {
            let mut calls = 0;
            let result = filter(&input(), |op, params| {
                calls += 1;
                match op {
                    "options.module.get" => { assert_eq!(params, &json!({"key":SETTING})); Ok(rows.clone()) },
                    "auth.visible" => {
                        assert_eq!(params["user_id"], 42); // The hook context, never a body field.
                        assert_eq!(params["rules"], json!([
                            {"power":"verify","verify_types":["7"]}, {"power":"vip","verify_types":[]}
                        ]));
                        Ok(verdict.clone())
                    },
                    _ => panic!("unexpected host call")
                }
            });
            assert_eq!(calls, 2);
            let expected = verdict.as_array().unwrap().iter().filter(|v| v.as_bool()==Some(true)).count();
            if expected == 0 { assert_eq!(result, Value::Null); continue; }
            assert_eq!(result["request_id"], "keep");
            assert_eq!(result["data"]["modules"], input()["value"]["data"]["modules"]);
            let menus = result["data"]["sns_nav_menu"].as_array().unwrap();
            assert_eq!(menus[0], input()["value"]["data"]["sns_nav_menu"][0]);
            assert_eq!(menus.len(), 1 + expected);
            assert!(menus[1..].iter().all(|m| m["menu_type"]=="link" && m.get("menu_key").is_none()));
            if expected == 2 { assert_eq!(menus[1]["link"], "/verified"); assert_eq!(menus[2]["target"], true); }
        }
    }

    #[test]
    fn guest_defaults_and_encoded_settings_are_safe() {
        let mut guest = input(); guest["context"] = json!({}); guest["value"]["data"]["sns_nav_menu"] = Value::Null;
        let result = filter(&guest, |op, params| {
            if op == "options.module.get" { return Ok(json!(json!([{"name":"<b>A&B</b>", "desc":"\"内容\"", "link":"/path?q=a&b=c", "icon":"<i class='ri-lock-line'></i>"}]).to_string())); }
            assert_eq!(params["user_id"], 0);
            assert_eq!(params["rules"][0]["power"], "verify");
            Ok(json!([true]))
        });
        let menu = &result["data"]["sns_nav_menu"][0];
        assert_eq!(menu["name"], "&lt;b&gt;A&amp;B&lt;/b&gt;");
        assert_eq!(menu["desc"], "&quot;内容&quot;");
        assert_eq!(menu["icon"], "<i class=\"remix-icon ri-lock-line\"></i>");
        assert_eq!(menu["target"], false);
    }

    #[test]
    fn failures_never_add_buttons_or_break_home() {
        for settings in [Value::Null, json!([]), json!("invalid json"), json!({}), json!([{"name":"","link":"/x"}])] {
            assert_eq!(filter(&input(), |op, _| { assert_eq!(op,"options.module.get"); Ok(settings.clone()) }), Value::Null);
        }
        assert_eq!(filter(&input(), |_, _| Err("unavailable".into())), Value::Null);
        for verdict in [Err("host failure".into()), Ok(Value::Null), Ok(json!([])), Ok(json!(["true"])), Ok(json!([true,false]))] {
            assert_eq!(filter(&input(), |op, _| {
                if op=="options.module.get" { Ok(json!([{"name":"A","link":"/a"}])) } else { verdict.clone() }
            }), Value::Null);
        }
        let mut failed = input(); failed["value"]["code"] = json!(403);
        assert_eq!(filter(&failed, |_, _| panic!("must not query host")), Value::Null);
    }

    #[test]
    fn links_and_icons_reject_active_content() {
        for link in ["/board/opaque-id", "/", "https://usd.fan/path", "http://example.com"] { assert!(valid_link(link)); }
        for link in ["", "//example.com", "/\\example.com", "javascript:alert(1)", "data:text/html,a", "https://", "https:///a", "/a\nb", " /a", "https://a b"] { assert!(!valid_link(link), "{link}"); }
        assert_eq!(icon(&json!("<img src=x onerror=alert(1)>")), "");
        assert_eq!(icon(&json!("ri-star-line")), "<i class=\"remix-icon ri-star-line\"></i>");
    }
}
