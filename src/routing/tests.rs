use super::*;

struct Fixture {
    cfg: Value,
    post: Value,
    card: Value,
    answer: Value,
    missing: bool,
    denied: bool,
    private_board: bool,
    src_policy: &'static str,
    dest_policy: &'static str,
    allowed_types: Value,
    after: Option<&'static str>,
    claimed: bool,
    requests: usize,
    moves: Vec<Value>,
}
impl Fixture {
    fn new() -> Self {
        Self {
            cfg: json!({"enabled":1,"active":1,"authors":"11","boards":"1,2","since":89,"revision":1,"key_ref":"secret:v1:example"}),
            post: json!({"post_id":7,"author_id":11,"bbs_id":1,"status":"publish","kind":"article","published_at":91,"modified_at":91,"power":"open","content":"raw-marker","meta":{"hidden_content":"hidden-marker"}}),
            card: json!({"post_id":7,"author_id":11,"post_status":"publish","is_open":true,"has_access":true,"bbs_access":true,"is_private":false,"has_hidden":false,"title_text":"标题","content":"正文"}),
            answer: json!({"type":"choice","choice":"board_2","confidence":0.94}),
            missing: false,
            denied: false,
            private_board: false,
            src_policy: "",
            dest_policy: "",
            allowed_types: json!([]),
            after: None,
            claimed: false,
            requests: 0,
            moves: vec![],
        }
    }
    fn call(&mut self, op: &str, a: &Value) -> Result<Value, String> {
        Ok(match op {
            "db.prefix" => json!("ls_"),
            "db.query" => json!([self.cfg]),
            "db.execute" => {
                assert!(a["sql"].as_str().unwrap().starts_with("INSERT IGNORE INTO ls_usdfan_routing_seen"));
                assert_eq!(a["params"], json!([7, 1]));
                let affected = !self.claimed;
                self.claimed = true;
                json!({"affected":u8::from(affected)})
            }
            "post.get" => self.post.clone(),
            "post.present" => {
                assert_eq!(a["user_id"], 0);
                json!({"items":[self.card]})
            }
            "post.render" => {
                assert_eq!(a["text"], "正文");
                json!("正文摘要")
            }
            "bbs.get" => {
                if a["bbs_id"] == 2 {
                    match self.after {
                        Some("private_during_discovery") => self.card["is_private"] = json!(true),
                        Some("move_during_discovery") => self.post["bbs_id"] = json!(3),
                        Some("edit_during_discovery") => self.post["modified_at"] = json!(92),
                        _ => {}
                    }
                }
                if self.missing && a["bbs_id"] == 2 {
                    return Err("NOT_FOUND: removed".into());
                }
                json!({"bbs_id":a["bbs_id"],"name":"讨论","description":"板块简介","settings":{"publish_types": self.allowed_types, "content_audit_policy": if a["bbs_id"]==2 {self.dest_policy} else {self.src_policy},"visit_password":"secret-marker"}})
            }
            "bbs.access.check" => {
                json!({"allowed":!((self.denied && a["bbs_id"]==2 && a["action"]=="publish") || (self.private_board && a["bbs_id"]==2 && a["user_id"]==0))})
            }
            "http.safe_fetch" => {
                self.requests += 1;
                assert_eq!(a["url"], ENDPOINT);
                assert_eq!(a["secret_refs"], json!({"headers":"secret:v1:example"}));
                assert!(a["headers"].get("Authorization").is_none());
                assert_eq!(a["follow_redirects"], false);
                let body: Value = serde_json::from_str(a["body"].as_str().unwrap()).unwrap();
                assert_eq!(body["model"], "jev-latest");
                assert_eq!(body["state"], json!({"title":"标题","excerpt":"正文摘要"}));
                assert_eq!(body.pointer("/questions/board/type").unwrap(), "choice");
                assert!(!body.to_string().contains("marker"));
                match self.after {
                    Some("edit") => self.post["modified_at"] = json!(92),
                    Some("move") => self.post["bbs_id"] = json!(3),
                    Some("revoke") => self.cfg["active"] = json!(0),
                    Some("privatize") => self.card["has_access"] = json!(false),
                    Some("audit_after_request") => self.dest_policy = "audit",
                    Some("skip_inherit_after_request") => self.dest_policy = "",
                    Some("board_delete") => self.missing = true,
                    Some("denied") => self.denied = true,
                    Some("http") => return Err("transient endpoint failure".into()),
                    _ => {}
                }
                json!({"status":200,"body":json!({"answers":{"board":self.answer}}).to_string()})
            }
            "post.update" => {
                self.moves.push(a.clone());
                Value::Null
            }
            _ => panic!("unexpected {op}"),
        })
    }
    fn run(&mut self) -> Result<(), String> {
        let event =
            json!({"payload":{"post_id":7,"author_id":11,"bbs_id":self.post["bbs_id"],"post_type":"article"}});
        published(&event, &mut |op, a| self.call(op, a))
    }
}
#[test]
fn native_author_move_once() {
    for source in [0, 1] {
        let mut h = Fixture::new();
        h.post["bbs_id"] = json!(source);
        h.run().unwrap();
        h.run().unwrap();
        assert_eq!(h.requests, 1);
        assert_eq!(h.moves, vec![json!({"post_id":7,"actor_id":11,"patch":{"bbs_id":2}})]);
    }
}
#[test]
fn closed_scope_never_contacts_jev() {
    for case in [
        "disabled",
        "inactive",
        "author",
        "old",
        "draft",
        "outside",
        "pay",
        "not_guest",
        "hidden",
        "deleted_board",
        "private_board",
        "denied_board",
        "types",
    ] {
        let mut h = Fixture::new();
        match case {
            "disabled" => h.cfg["enabled"] = json!(0),
            "inactive" => h.cfg["active"] = json!(0),
            "author" => h.cfg["authors"] = json!("2"),
            "old" => h.cfg["since"] = json!(91),
            "draft" => h.post["status"] = json!("pending"),
            "outside" => h.post["bbs_id"] = json!(3),
            "pay" => h.post["power"] = json!("pay"),
            "not_guest" => h.card["bbs_access"] = json!(false),
            "hidden" => h.card["has_hidden"] = json!(true),
            "deleted_board" => h.missing = true,
            "private_board" => h.private_board = true,
            "denied_board" => h.denied = true,
            "types" => h.allowed_types = json!(["video"]),
            _ => unreachable!(),
        }
        h.run().unwrap();
        assert_eq!((h.requests, h.moves.len()), (0, 0), "{case}");
    }
}
#[test]
fn cannot_bypass_destination_moderation_by_moving_an_already_published_post() {
    for (src, dest, expected) in
        [("skip", "audit", 0), ("", "audit", 0), ("skip", "", 0), ("", "", 1), ("skip", "skip", 1)]
    {
        let mut h = Fixture::new();
        (h.src_policy, h.dest_policy) = (src, dest);
        h.run().unwrap();
        assert_eq!((h.requests, h.moves.len()), (expected, expected), "{src}/{dest}");
    }
    for (change, source, dest) in [("audit_after_request", "", ""), ("skip_inherit_after_request", "skip", "skip")]
    {
        let mut h = Fixture::new();
        (h.src_policy, h.dest_policy) = (source, dest);
        h.after = Some(change);
        h.run().unwrap();
        assert_eq!((h.requests, h.moves.len()), (1, 0), "{change}");
    }
}

#[test]
fn discovery_must_not_export_a_stale_public_snapshot() {
    for change in ["private_during_discovery", "move_during_discovery", "edit_during_discovery"] {
        let mut h = Fixture::new();
        h.after = Some(change);
        h.run().unwrap();
        assert_eq!((h.requests, h.moves.len()), (0, 0), "{change}");
    }
}

#[test]
fn uncertain_stale_and_invalid_answers_do_not_move() {
    for answer in [
        json!({"type":"choice","choice":"board_2","confidence":0.79}),
        json!({"type":"choice","choice":"board_999","confidence":1}),
        json!({"type":"choice","choice":"keep","confidence":1}),
        json!({"type":"choice","choice":"board_1","confidence":1}),
        json!({"type":"choice","choice":"board_2","confidence":1.4}),
        json!({"choice":"board_2","confidence":"0.99"}),
    ] {
        let mut h = Fixture::new();
        h.answer = answer;
        h.run().unwrap();
        assert!(h.moves.is_empty());
    }
    for reason in ["edit", "move", "revoke", "privatize", "board_delete", "denied", "http"] {
        let mut h = Fixture::new();
        h.after = Some(reason);
        let _ = h.run();
        assert_eq!(h.requests, 1);
        assert!(h.moves.is_empty(), "{reason}");
    }
}
#[test]
fn saving_requires_host_admin_and_uses_secret_vault() {
    for flags in [
        json!({"params":{"is_admin":true,"from_admin":true}}),
        json!({"from_admin":true}),
        json!({"is_admin":true}),
    ] {
        assert!(admin("routing_save", &flags, &mut |_, _| panic!("unauthorized host call")).is_err());
    }
    let params = json!({"from_admin":true,"is_admin":true,"params":{"enabled":"1","authors":"1, 2，3","boards":"7,8","key":"test-key"}});
    let mut row = json!({"enabled":0,"authors":"","boards":"","key_ref":"","revision":0});
    let mut ops = vec![];
    let view = admin("routing_save", &params, &mut |op, a| {
        ops.push(op.to_owned());
        Ok(match op {
            "db.prefix" => json!("ls_"),
            "db.query" => json!([row]),
            "secret.put" => {
                assert_eq!(a["scope"], SITE);
                assert_eq!(
                    serde_json::from_str::<Value>(a["value"].as_str().unwrap()).unwrap(),
                    json!({"Authorization":"Bearer test-key"})
                );
                json!({"secret_ref":"secret:v1:new"})
            }
            "db.execute" => {
                assert_eq!(a["params"], json!([1, "1,2,3", "7,8", "secret:v1:new", 0]));
                row = json!({"enabled":1,"authors":"1,2,3","boards":"7,8","key_ref":"secret:v1:new","revision":1});
                json!({"affected":1})
            }
            _ => panic!("{op}"),
        })
    })
    .unwrap();
    assert_eq!(view, json!({"enabled":true,"authors":"1,2,3","boards":"7,8","configured":true}));
    assert_eq!(ops, ["db.prefix", "db.query", "secret.put", "db.execute", "db.query"]);
    for raw in ["1,0", "-1", "1e3", "18446744073709551616", "1,2,3"] {
        assert!(ids(&json!(raw), 2).is_err());
    }
}
