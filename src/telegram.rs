//! Signed Cloudflare bridge for group review and shared native Bot configuration.
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

type Call<'a> = dyn FnMut(&str, &Value) -> Result<Value, String> + 'a;
pub(crate) mod push;

const TOKEN_KEY: &str = "ls_oauth_telegram_bot_token";
const USERNAME_KEY: &str = "ls_oauth_telegram_bot_username";

fn text(v: &Value) -> &str { v.as_str().unwrap_or("") }
fn hex(bytes: &[u8]) -> String { bytes.iter().map(|b| format!("{b:02x}")).collect() }
fn digest(s: &str) -> String { hex(&Sha256::digest(s.as_bytes())) }
fn unhex(s: &str) -> Result<Vec<u8>, String> {
    if s.len() % 2 != 0 || !s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) { return Err("签名凭据格式错误".into()); }
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).map_err(|_| "签名凭据格式错误".into())).collect()
}
fn hmac(key: &[u8], message: &[u8]) -> String {
    let mut padded = [0u8; 64];
    let hashed;
    let key = if key.len() > 64 { hashed = Sha256::digest(key); hashed.as_slice() } else { key };
    padded[..key.len()].copy_from_slice(key);
    let mut inner = Sha256::new();
    inner.update(padded.map(|v| v ^ 0x36)); inner.update(message);
    let mut outer = Sha256::new();
    outer.update(padded.map(|v| v ^ 0x5c)); outer.update(inner.finalize());
    hex(&outer.finalize())
}
fn equal(a: &str, b: &str) -> bool {
    let mut diff = a.len() ^ b.len();
    for i in 0..a.len().max(b.len()) { diff |= (a.as_bytes().get(i).copied().unwrap_or(0) ^ b.as_bytes().get(i).copied().unwrap_or(0)) as usize; }
    diff == 0
}
fn material(scope: &str, envelope: &Value) -> String {
    format!("usdfan-tg-v1\n{scope}\n{}\n{}\n{}\n{}", text(&envelope["action"]), envelope["timestamp"], text(&envelope["nonce"]), text(&envelope["payload"]))
}
fn signed(secret: &str, scope: &str, action: &str, payload: &Value, now: i64, nonce: &str) -> Result<Value, String> {
    let mut e = json!({"v":1,"action":action,"timestamp":now,"nonce":nonce,"payload":payload.to_string()});
    e["signature"] = json!(hmac(&unhex(secret)?, material(scope, &e).as_bytes()));
    Ok(e)
}
fn verify(secret: &str, scope: &str, e: &Value, action: &str, now: i64, expected_nonce: Option<&str>) -> Result<Value, String> {
    let stamp = e["timestamp"].as_i64().ok_or("回调认证失败")?;
    let nonce = text(&e["nonce"]);
    if secret.len() != 64 || e["v"] != 1 || e["action"] != action || (now as i128 - stamp as i128).abs() > 300
        || nonce.len() != 32 || unhex(nonce).is_err() || expected_nonce.is_some_and(|n| n != nonce)
        || !e["payload"].is_string() || text(&e["payload"]).len() > 65536
        || !equal(&hmac(&unhex(secret)?, material(scope, e).as_bytes()), text(&e["signature"])) { return Err("回调认证失败".into()); }
    serde_json::from_str(text(&e["payload"])).map_err(|_| "回调正文格式错误".into())
}

// Origins only; http.safe_fetch additionally validates DNS and every redirect target.
fn origin(raw: &str) -> Result<String, String> {
    let s = raw.trim_end_matches('/');
    let host = s.strip_prefix("https://").ok_or("地址必须使用 HTTPS")?;
    if host.is_empty() || host.len() > 253 || !host.contains('.') || host.ends_with(".local")
        || !host.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
        || host.bytes().all(|b| b.is_ascii_digit() || b == b'.')
        || host.split('.').any(|part| part.is_empty() || part.starts_with('-') || part.ends_with('-')) { return Err("请填写不带路径、端口或参数的 HTTPS 站点地址".into()); }
    Ok(format!("https://{}", host.to_ascii_lowercase()))
}
fn valid_id(value: &Value) -> Option<String> {
    let s = value.as_str().map(str::to_string).or_else(|| value.as_u64().map(|v| v.to_string()))?;
    if s.starts_with('0') || !s.bytes().all(|b| b.is_ascii_digit()) || s.parse::<u64>().ok()? > 9_007_199_254_740_991 { None } else { Some(s) }
}
fn table(call: &mut Call<'_>) -> Result<String, String> {
    let prefix = call("db.prefix", &json!({}))?;
    let prefix = prefix.as_str().ok_or("数据库前缀不可用")?;
    if !prefix.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') { return Err("数据库前缀无效".into()); }
    Ok(format!("{prefix}usdfan_telegram"))
}
fn defaults() -> Value {
    json!({"worker_url":"","group":"","mode":"off","join_flow":"miniapp","welcome_template":"欢迎 {username} 加入 USD.FAN！","instruction":"本群仅接受已绑定 Telegram 的 USD.FAN 用户。请登录论坛，在账号设置中完成 Telegram 绑定。","bind_url":""})
}
pub fn initialize(call: &mut Call<'_>, enabled: bool) -> Result<(), String> {
    let t = table(call)?;
    call("db.execute", &json!({"sql":format!("CREATE TABLE IF NOT EXISTS {t} (id TINYINT UNSIGNED PRIMARY KEY, settings LONGTEXT NOT NULL, bridge_secret VARCHAR(64) NOT NULL DEFAULT '', synced_revision VARCHAR(64) NOT NULL DEFAULT '', sync_error VARCHAR(255) NOT NULL DEFAULT '', enabled TINYINT NOT NULL DEFAULT 1, generation BIGINT UNSIGNED NOT NULL DEFAULT 0) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4")}))?;
    call("db.execute", &json!({"sql":format!("INSERT IGNORE INTO {t} (id,settings) VALUES (1,?)"),"params":[defaults().to_string()]}))?;
    call("db.execute", &json!({"sql":format!("UPDATE {t} SET generation=generation+1,enabled=? WHERE id=1 AND enabled<>?"),"params":[if enabled {1} else {0},if enabled {1} else {0}]}))?;
    Ok(())
}
fn state(call: &mut Call<'_>) -> Result<Value, String> {
    let t = table(call)?;
    let rows = call("db.query", &json!({"sql":format!("SELECT settings,bridge_secret,synced_revision,sync_error,enabled,generation FROM {t} WHERE id=1")}))?;
    let mut s = rows.as_array().and_then(|r| r.first()).cloned().ok_or("Telegram 模块尚未初始化，请重新启用模块")?;
    s["settings"] = serde_json::from_str(text(&s["settings"])).map_err(|_| "Telegram 配置损坏")?;
    // Preserve active legacy groups during an upgrade; a paused installation can adopt Mini App.
    if s["settings"]["join_flow"].is_null() {s["settings"]["join_flow"]=json!(if s["settings"]["mode"]=="off" {"miniapp"}else{"legacy"});}
    if s["settings"]["welcome_template"].is_null() {s["settings"]["welcome_template"]=defaults()["welcome_template"].clone();}
    if s["settings"]["join_flow"]=="miniapp" && s["settings"]["instruction"]=="本群仅接受已绑定 Telegram 的 USD.FAN 用户。请登录论坛，在账号设置中完成 Telegram 绑定，再重新申请入群。" {s["settings"]["instruction"]=defaults()["instruction"].clone();}
    Ok(s)
}
fn bot_token(call: &mut Call<'_>) -> Result<String, String> {
    let value = call("options.get", &json!({"key":TOKEN_KEY,"source":true}))?;
    Ok(text(&value).trim().to_owned())
}

fn runtime(s: &Value, call: &mut Call<'_>) -> Result<Value, String> {
    let site = call("site.info", &json!({}))?;
    let forum = origin(text(&site["home_url"]))?;
    let c = &s["settings"];
    let mut cfg = json!({
        "forum_origin":forum,"worker_url":c["worker_url"],"group":c["group"],"generation":s["generation"].as_u64().unwrap_or(0),
        "mode":if s["enabled"].as_i64()==Some(1) {text(&c["mode"])} else {"off"},
        "instruction":c["instruction"],"bind_url":if text(&c["bind_url"]).is_empty(){forum.as_str()}else{text(&c["bind_url"])},
        "join_flow":c["join_flow"],"welcome_template":c["welcome_template"],
        "bot_token":bot_token(call)?,
        "bot_username":text(&call("options.get", &json!({"key":USERNAME_KEY,"source":true}))?).trim().trim_start_matches('@')
    });
    cfg["source_revision"] = json!(digest(&cfg.to_string()));
    Ok(cfg)
}
fn now(call: &mut Call<'_>) -> Result<i64, String> {
    call("site.info", &json!({}))?["now_unix"].as_i64().ok_or("站点时间不可用".into())
}
fn require_admin(input: &Value) -> Result<(), String> {
    if input["is_admin"].as_bool() == Some(true) && input["from_admin"].as_bool() == Some(true) { Ok(()) } else { Err("请从后台管理页面操作".into()) }
}
fn public_state(s: &Value, cfg: &Value) -> Value {
    json!({"settings":s["settings"],"paired":!text(&s["bridge_secret"]).is_empty(),"bot_username":cfg["bot_username"],"bot_configured":!text(&cfg["bot_token"]).is_empty(),"source_revision":cfg["source_revision"],"synced":s["synced_revision"]==cfg["source_revision"] && text(&s["sync_error"]).is_empty(),"sync_error":s["sync_error"]})
}
fn record_sync(call: &mut Call<'_>, revision: &str, error: &str) -> Result<(), String> {
    let t = table(call)?;
    call("db.execute", &json!({"sql":format!("UPDATE {t} SET synced_revision=?,sync_error=? WHERE id=1"),"params":[revision,error]}))?;
    Ok(())
}
fn cloud(s: &Value, action: &str, payload: &Value, call: &mut Call<'_>) -> Result<Value, String> {
    let secret = text(&s["bridge_secret"]);
    if secret.len()!=64 || unhex(secret).is_err() { return Err("请先保存配对密钥".into()); }
    let url = origin(text(&s["settings"]["worker_url"]))? + "/control";
    let nonce = call("random.bytes", &json!({"length":16}))?;
    let request = signed(secret,"cloud",action,payload,now(call)?,text(&nonce["hex"]))?;
    let response = call("http.safe_fetch", &json!({"url":url,"method":"POST","headers":{"Content-Type":"application/json"},"body":request.to_string(),"timeout_ms":45000,"max_bytes":262144})).map_err(|_| "Worker 连接失败，请检查地址和部署".to_string())?;
    if response["redirects"].as_u64()!=Some(0) || response["url"]!=url { return Err("Worker 地址发生跳转，请填写最终 HTTPS 地址".into()); }
    let body:Value=serde_json::from_str(text(&response["body"])).map_err(|_| "Worker 返回格式错误")?;
    let reply=verify(secret,"cloud_response",&body["reply"],action,now(call)?,Some(text(&request["nonce"]))).map_err(|_| "Worker 配对验证失败".to_string())?;
    if reply["ok"]!=true {
        let code=text(&reply["error"]);
        let code=if code.len()<=80 && code.bytes().all(|b|b.is_ascii_lowercase()||b==b'_'){code}else{"request_failed"};
        return Err(format!("Worker 操作失败：{code}"));
    }
    Ok(reply["data"].clone())
}
fn sync(s:&Value, call:&mut Call<'_>) -> Result<Value,String> {
    let cfg=runtime(s,call)?;
    let result: Result<Value, String>=(|| {
        let probe=cloud(s,"probe",&json!({}),call)?;
        if probe["service"]!="usdfan-telegram" || probe["forum_origin"]!=cfg["forum_origin"] { return Err("Worker 站点配对不匹配".into()); }
        let features=probe["features"].as_array();
        if !["miniapp_v1","welcome_v1"].iter().all(|name|features.is_some_and(|values|values.iter().any(|value|value==name))) {return Err("请先升级 Cloudflare Worker，当前云端尚不支持审核页和欢迎语".into());}
        let result=cloud(s,"sync",&json!({"source_revision":cfg["source_revision"]}),call)?;
        if result["source_revision"]!=cfg["source_revision"] { return Err("配置已变化，请重新同步".into()); }
        Ok(result)
    })();
    match &result { Ok(_)=>record_sync(call,text(&cfg["source_revision"]),"")?,Err(e)=>record_sync(call,"",e)? }
    result
}
fn validate_settings(value:&Value, forum:&str)->Result<Value,String> {
    let mut c=defaults();
    for key in ["worker_url","group","mode","instruction","bind_url","join_flow","welcome_template"] {
        let v=value[key].as_str().ok_or_else(||format!("缺少设置：{key}"))?.trim();
        c[key]=json!(v);
    }
    c["worker_url"]=json!(origin(text(&c["worker_url"]))?);
    if !["off","observe","auto"].contains(&text(&c["mode"])) { return Err("审核模式无效".into()); }
    if !["miniapp","legacy"].contains(&text(&c["join_flow"])) { return Err("入群流程无效".into()); }
    if text(&c["welcome_template"]).chars().count()>1000 {return Err("欢迎语最多 1000 字".into());}
    let group=text(&c["group"]);
    let username=group.strip_prefix('@').is_some_and(|s| (5..=32).contains(&s.len()) && s.bytes().all(|b|b.is_ascii_alphanumeric()||b==b'_'));
    let id=group.strip_prefix('-').and_then(|s|valid_id(&json!(s))).is_some();
    if !(username||id||(group.is_empty()&&c["mode"]=="off")) { return Err("请填写 @群用户名或负数群 ID".into()); }
    if text(&c["instruction"]).chars().count()>1000 || text(&c["instruction"]).is_empty() {return Err("绑定说明需为 1 至 1000 字".into());}
    let url=text(&c["bind_url"]);
    if !url.is_empty() && (url.len()>2000 || !(url==forum || url.starts_with(&(forum.to_string()+"/"))) || url.chars().any(|ch|ch.is_control()||ch.is_whitespace()||ch=='\\')) {return Err("绑定入口需为本站 HTTPS 地址".into());}
    Ok(c)
}
fn eligibility(payload:&Value,cfg:&Value,call:&mut Call<'_>)->Result<Value,String> {
    let list=payload["telegram_ids"].as_array().ok_or("缺少 Telegram ID 列表")?;
    if list.is_empty()||list.len()>20 {return Err("每次最多查询 20 个 Telegram ID".into());}
    let ids:BTreeSet<String>=list.iter().map(|v|valid_id(v).ok_or_else(||"Telegram ID 无效".to_string())).collect::<Result<_,_>>()?;
    let p=call("db.prefix",&json!({}))?;
    let p=p.as_str().filter(|s|s.bytes().all(|b|b.is_ascii_alphanumeric()||b==b'_')).ok_or("数据库前缀无效")?;
    let marks=vec!["?";ids.len()].join(",");
    let mut params=vec![json!("telegram")]; params.extend(ids.iter().map(|s|json!(s)));
    let found=call("db.query",&json!({"sql":format!("SELECT openid,user_id FROM {p}users_oauth WHERE provider=? AND openid IN ({marks})"),"params":params}))?;
    let mut bindings=BTreeMap::new();
    for row in found.as_array().ok_or("绑定查询返回格式错误")? {
        let tg=valid_id(&row["openid"]).ok_or("绑定身份格式错误")?;
        let uid=row["user_id"].as_u64().filter(|v|*v>0).ok_or("绑定账号无效")?;
        if !ids.contains(&tg)||bindings.insert(tg,uid).is_some(){return Err("绑定结果不唯一".into());}
    }
    let targets:BTreeSet<u64>=bindings.values().copied().collect();
    let active=if targets.is_empty(){json!([])}else{call("user.recommendable",&json!({"user_id":0,"target_ids":targets}))?};
    let active:BTreeSet<u64>=active.as_array().ok_or("账号状态查询返回格式错误")?.iter().map(|v|v.as_u64().filter(|id|targets.contains(id)).ok_or_else(||"账号状态查询返回格式错误".to_string())).collect::<Result<_,_>>()?;
    let items:Vec<_>=ids.iter().map(|id|{
        let uid=bindings.get(id);
        let eligible=cfg["mode"]!="off" && uid.is_some_and(|uid|active.contains(uid));
        let reason=if cfg["mode"]=="off"{"paused"}else if uid.is_none(){"unbound"}else if !eligible{"account_unavailable"}else{"bound"};
        json!({"telegram_id":id,"eligible":eligible,"reason":reason})
    }).collect();
    Ok(json!({"items":items,"mode":cfg["mode"],"source_revision":cfg["source_revision"]}))
}

pub fn handle(event:&str,input:&Value,mut call:impl FnMut(&str,&Value)->Result<Value,String>)->Result<Value,String> {
    if event=="telegram_eligibility"||event=="telegram_runtime_config" {
        let s=state(&mut call)?;
        let raw=input.pointer("/params/envelope").and_then(Value::as_str).ok_or("缺少回调签名")?;
        if raw.len()>70000{return Err("回调正文过大".into());}
        let e:Value=serde_json::from_str(raw).map_err(|_|"回调格式错误")?;
        let payload=verify(text(&s["bridge_secret"]),"forum",&e,event,now(&mut call)?,None)?;
        let used=call("cache.command",&json!({"command":"SET","keys":[format!("usdfan_enhance:tg:nonce:{}",text(&e["nonce"]))],"args":["1","NX","EX",600]}))?;
        if used!="OK" {return Err("回调签名已使用".into());}
        let cfg=runtime(&s,&mut call)?;
        let data=if event=="telegram_runtime_config"{cfg}else{eligibility(&payload,&cfg,&mut call)?};
        let reply=signed(text(&s["bridge_secret"]),"forum_response",event,&json!({"ok":true,"data":data}),now(&mut call)?,text(&e["nonce"]))?;
        return Ok(json!({"reply":reply}));
    }
    require_admin(input)?;
    if event == "telegram_admin_push_save" {
        return push::save(input, &mut call);
    }
    let mut s=state(&mut call)?;
    if event == "admin.page" {
        let cfg = runtime(&s, &mut call)?;
        let mut page = public_state(&s, &cfg);
        page["push"] = push::settings(&mut call)?.public();
        return Ok(page);
    }
    if event=="telegram_admin_save" {
        let raw=input.pointer("/params/config").and_then(Value::as_str).ok_or("缺少设置")?;
        if raw.len()>10000{return Err("设置过大".into());}
        let config:Value=serde_json::from_str(raw).map_err(|_|"设置格式错误")?;
        let site=call("site.info",&json!({}))?;
        let config=validate_settings(&config,&origin(text(&site["home_url"]))?)?;
        let key=input.pointer("/params/pairing_secret").and_then(Value::as_str).unwrap_or("").trim();
        if !key.is_empty() && (key.len()!=64||unhex(key).is_err()) {return Err("配对密钥应为 64 位小写十六进制".into());}
        if !key.is_empty(){s["bridge_secret"]=json!(key);}
        if text(&s["bridge_secret"]).is_empty(){return Err("首次保存需填写配对密钥".into());}
        s["settings"]=config;
        let t=table(&mut call)?;
        call("db.execute",&json!({"sql":format!("UPDATE {t} SET generation=generation+1,settings=?,bridge_secret=?,synced_revision='',sync_error='pending_sync' WHERE id=1"),"params":[s["settings"].to_string(),s["bridge_secret"]]}))?;
        s=state(&mut call)?;
        let outcome=sync(&s,&mut call);
        let cfg=runtime(&s,&mut call)?;
        let mut fresh=state(&mut call)?;
        fresh["settings"]=s["settings"].clone();
        return Ok(json!({"local":public_state(&fresh,&cfg),"cloud":outcome.as_ref().ok(),"saved":true,"synchronized":outcome.is_ok()}));
    }
    if event=="telegram_admin_sync" {let result=sync(&s,&mut call)?;let cfg=runtime(&s,&mut call)?;let fresh=state(&mut call)?;return Ok(json!({"local":public_state(&fresh,&cfg),"cloud":result}));}
    let action=match event {"telegram_admin_status"=>"status","telegram_admin_events"=>"events","telegram_admin_retry"=>"retry","telegram_admin_webhook_status"=>"webhook_status","telegram_admin_webhook_register"=>"webhook_register","telegram_admin_webhook_remove"=>"webhook_remove",_=>return Err("Telegram 管理动作不存在".into())};
    let params=&input["params"];
    if action=="webhook_remove" {
        s["settings"]["mode"]=json!("off");
        let t=table(&mut call)?;
        call("db.execute",&json!({"sql":format!("UPDATE {t} SET generation=generation+1,settings=?,synced_revision='',sync_error='pending_sync' WHERE id=1"),"params":[s["settings"].to_string()]}))?;
        s=state(&mut call)?;
    }
    let payload=match action {
        "events"=>json!({"status":params["status"],"offset":text(&params["offset"]).parse::<u32>().unwrap_or(0)}),
        "retry"=>json!({"event_key":params["event_key"]}),_=>json!({})};
    let remote=cloud(&s,action,&payload,&mut call)?;
    let cfg=runtime(&s,&mut call)?;
    Ok(json!({"local":public_state(&s,&cfg),"cloud":remote}))
}

pub fn shutdown(call:&mut Call<'_>)->Result<(),String> {
    initialize(call,false)?;
    let s=state(call)?;
    if !text(&s["settings"]["worker_url"]).is_empty() && !text(&s["bridge_secret"]).is_empty() {
        if let Err(e)=cloud(&s,"pause",&json!({}),call){record_sync(call,"",&e)?;}
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn hmac_rfc4231_and_signed_wire() {
        assert_eq!(hmac(&[0x0b;20],b"Hi There"),"b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7");
        let key="ab".repeat(32);
        let e=signed(&key,"forum","telegram_eligibility",&json!({"telegram_ids":["123"]}),1700000000,&"cd".repeat(16)).unwrap();
        assert_eq!(e["signature"], "c5d46848a97cf3e6ef8056cac856038375f7af4aac847eba401f31089771f69c");
        assert!(verify(&key,"forum",&e,"telegram_eligibility",1700000000,None).is_ok());
        for (scope,action,stamp,n) in [("cloud","telegram_eligibility",1700000000,None),("forum","telegram_runtime_config",1700000000,None),("forum","telegram_eligibility",1700000301,None),("forum","telegram_eligibility",1700000000,Some("bad"))] {assert!(verify(&key,scope,&e,action,stamp,n).is_err());}
        let mut tampered=e.clone();tampered["payload"]=json!("{}");assert!(verify(&key,"forum",&tampered,"telegram_eligibility",1700000000,None).is_err());
    }
    #[test]
    fn identifiers_and_origins_are_strict() {
        for value in [json!(0),json!("0123"),json!("1 OR 1"),json!("9007199254740992"),json!(-1)] {assert!(valid_id(&value).is_none());}
        assert_eq!(valid_id(&json!("7683516091")),Some("7683516091".into()));
        assert_eq!(origin("https://USD.FAN/"),Ok("https://usd.fan".into()));
        for value in ["http://usd.fan","https://a@usd.fan","https://usd.fan/path","https://127.0.0.1","https://usd.fan:443","https://usd.fan#x"]{assert!(origin(value).is_err());}
    }
    #[test]
    fn batched_eligibility_delegates_account_status_and_leaks_no_profile() {
        let cfg=json!({"mode":"auto","source_revision":"rev"});let mut count=0;
        let result=eligibility(&json!({"telegram_ids":["1","2","3","1"]}),&cfg,&mut |op,p|{
            count+=1;match op{
                "db.prefix"=>Ok(json!("ls_")),
                "db.query"=>{assert_eq!(p["params"],json!(["telegram","1","2","3"]));assert!(text(&p["sql"]).contains("provider=?"));Ok(json!([{"openid":"1","user_id":42},{"openid":"2","user_id":43}]))},
                "user.recommendable"=>{assert_eq!(p["user_id"],0);assert_eq!(p["target_ids"],json!([42,43]));Ok(json!([42]))},_=>panic!("unexpected call")
            }
        }).unwrap();
        assert_eq!(count,3);
        assert_eq!(result["items"],json!([{"telegram_id":"1","eligible":true,"reason":"bound"},{"telegram_id":"2","eligible":false,"reason":"account_unavailable"},{"telegram_id":"3","eligible":false,"reason":"unbound"}]));
        assert!(!result.to_string().contains("user_id"));
        assert!(eligibility(&json!({"telegram_ids":["1"]}),&cfg,&mut |_,_|Err("database unavailable".into())).is_err());
    }
    #[test]
    fn admin_cannot_be_forged_in_params() {
        for input in [json!({}),json!({"params":{"is_admin":true,"from_admin":true}}),json!({"is_admin":true})] {
            assert!(handle("telegram_admin_save",&input,|_,_|panic!("must reject before any host call")).is_err());
        }
    }
    #[test]
    fn public_state_never_returns_secrets() {
        let s=json!({"settings":defaults(),"bridge_secret":"DO_NOT_LEAK","synced_revision":"rev","sync_error":""});
        let out=public_state(&s,&json!({"bot_token":"SECRET_TOKEN","bot_username":"usdfan_bot","source_revision":"rev"}));
        assert!(!out.to_string().contains("DO_NOT_LEAK"));assert!(!out.to_string().contains("SECRET_TOKEN"));
    }

    #[test]
    fn upgrade_preserves_active_legacy_flow_and_adopts_miniapp_when_paused() {
        for (mode, expected) in [("auto","legacy"),("off","miniapp")] {
            let old=json!({"mode":mode,"group":"@test_group","worker_url":"https://gate.example","instruction":"现有说明","bind_url":""});
            let result=state(&mut |op,_|match op {
                "db.prefix"=>Ok(json!("ls_")),
                "db.query"=>Ok(json!([{"settings":old.to_string(),"bridge_secret":"private-key","enabled":1}])),
                _=>panic!("unexpected operation: {op}")
            }).unwrap();
            assert_eq!(result["settings"]["join_flow"],expected);
            assert_eq!(result["settings"]["instruction"],"现有说明");
            assert_eq!(result["settings"]["welcome_template"],"欢迎 {username} 加入 USD.FAN！");
            assert_eq!(result["bridge_secret"],"private-key");
        }
    }

    #[test]
    fn welcome_settings_preserve_placeholders_and_reject_invalid_flow_or_oversized_text() {
        let mut cfg=defaults();cfg["worker_url"]=json!("https://gate.example");
        cfg["welcome_template"]=json!("欢迎 {username}，ID：{userid}");
        assert_eq!(validate_settings(&cfg,"https://forum.example").unwrap()["welcome_template"],cfg["welcome_template"]);
        cfg["welcome_template"]=json!("");assert!(validate_settings(&cfg,"https://forum.example").is_ok());
        cfg["welcome_template"]=json!("字".repeat(1001));assert!(validate_settings(&cfg,"https://forum.example").is_err());
        cfg["welcome_template"]=json!("欢迎");cfg["join_flow"]=json!("untrusted");assert!(validate_settings(&cfg,"https://forum.example").is_err());
    }

    #[test]
    fn old_worker_cannot_be_reported_as_supporting_new_features() {
        let key="ab".repeat(32);let nonce="cd".repeat(16);let mut settings=defaults();settings["worker_url"]=json!("https://gate.example");
        let row=json!({"settings":settings,"bridge_secret":key,"enabled":1,"generation":1});let mut marked=false;
        let error=sync(&row,&mut |op,p|match op {
            "db.prefix"=>Ok(json!("ls_")),
            "site.info"=>Ok(json!({"home_url":"https://forum.example","now_unix":1700000000})),
            "options.get"=>Ok(if p["key"]==TOKEN_KEY{json!("42:SECRET_TOKEN")}else{json!("usdfan_bot")}),
            "random.bytes"=>Ok(json!({"hex":nonce})),
            "http.safe_fetch"=>{
                let request:Value=serde_json::from_str(text(&p["body"])).unwrap();assert_eq!(request["action"],"probe");
                let reply=signed(&key,"cloud_response","probe",&json!({"ok":true,"data":{"service":"usdfan-telegram","version":"1.3.0","forum_origin":"https://forum.example"}}),1700000000,&nonce).unwrap();
                Ok(json!({"url":"https://gate.example/control","redirects":0,"body":json!({"reply":reply}).to_string()}))
            },
            "db.execute"=>{marked=true;assert_eq!(p["params"][0],"");Ok(json!({"affected":1}))},
            _=>panic!("unexpected operation: {op}")
        }).unwrap_err();
        assert!(marked);assert!(error.contains("请先升级 Cloudflare Worker"));
    }

    #[test]
    fn authenticated_runtime_is_signed_and_replays_stop_before_credentials_are_read() {
        let key="ab".repeat(32);
        let e=signed(&key,"forum","telegram_runtime_config",&json!({}),1700000000,&"cd".repeat(16)).unwrap();
        let input=json!({"params":{"envelope":e.to_string()}});
        let mut used=false;
        let mut credential_reads=0;
        let mut call=|op:&str,p:&Value|->Result<Value,String>{match op {
            "db.prefix"=>Ok(json!("ls_")),
            "db.query"=>Ok(json!([{"settings":defaults().to_string(),"bridge_secret":key,"enabled":1,"generation":0,"synced_revision":"","sync_error":""}])),
            "site.info"=>Ok(json!({"home_url":"https://forum.example","now_unix":1700000000})),
            "cache.command"=>{assert_eq!(p["command"],"SET");if used{Ok(Value::Null)}else{used=true;Ok(json!("OK"))}},
            "options.get"=>{credential_reads+=1;Ok(if p["key"]==TOKEN_KEY{json!("42:SECRET_TOKEN")}else{json!("usdfan_bot")})},
            _=>panic!("unexpected operation: {op}")
        }};
        let result=handle("telegram_runtime_config",&input,&mut call).unwrap();
        let payload=verify(&key,"forum_response",&result["reply"],"telegram_runtime_config",1700000000,Some(&"cd".repeat(16))).unwrap();
        assert_eq!(payload["data"]["bot_token"],"42:SECRET_TOKEN");
        assert!(handle("telegram_runtime_config",&input,&mut call).is_err());
        drop(call);
        assert_eq!(credential_reads,2);
    }

    #[test]
    fn failed_sync_keeps_saved_configuration_but_never_claims_success() {
        let key="ab".repeat(32);
        let mut settings=defaults();settings["worker_url"]=json!("https://gate.example");
        let input=json!({"is_admin":true,"from_admin":true,"params":{"config":settings.to_string(),"pairing_secret":key}});
        let mut row=json!({"settings":defaults().to_string(),"bridge_secret":"","enabled":1,"generation":0,"synced_revision":"","sync_error":""});
        let result=handle("telegram_admin_save",&input,|op,p|match op {
            "db.prefix"=>Ok(json!("ls_")),
            "db.query"=>Ok(json!([row.clone()])),
            "db.execute"=>{
                if text(&p["sql"]).contains("settings=?,bridge_secret=?") {
                    row["settings"]=p["params"][0].clone();row["bridge_secret"]=p["params"][1].clone();row["generation"]=json!(1);row["sync_error"]=json!("pending_sync");
                }else if text(&p["sql"]).contains("synced_revision=?,sync_error=?"){
                    row["synced_revision"]=p["params"][0].clone();row["sync_error"]=p["params"][1].clone();
                }
                Ok(json!({"affected":1}))
            },
            "site.info"=>Ok(json!({"home_url":"https://forum.example","now_unix":1700000000})),
            "options.get"=>Ok(if p["key"]==TOKEN_KEY{json!("42:SECRET_TOKEN")}else{json!("usdfan_bot")}),
            "random.bytes"=>Ok(json!({"hex":"cd".repeat(16)})),
            "http.safe_fetch"=>Err("offline".into()),
            _=>panic!("unexpected operation: {op}")
        }).unwrap();
        assert_eq!(result["saved"],true);assert_eq!(result["synchronized"],false);assert_eq!(result["local"]["synced"],false);
        assert_eq!(result["local"]["settings"],settings);
        assert!(!result.to_string().contains("SECRET_TOKEN"));assert!(!result.to_string().contains(&key));
    }
}
