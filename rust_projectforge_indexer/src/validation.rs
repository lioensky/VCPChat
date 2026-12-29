//! Validation decisions stay native. Worker performs ecosystem analysis only.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashMap;

const MAX_RESPONSE: usize = 2 * 1024 * 1024;
const MAX_DIAGNOSTICS: usize = 10_000;

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Diagnostic {
    pub line: usize,
    pub column: usize,
    pub severity: String,
    pub message: String,
    pub rule_id: Option<String>,
    pub fatal: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Review {
    file_path: String,
    before_text_hash: String,
    after_text_hash: String,
    pub supported: bool,
    pub validator_version: String,
    pub introduced: Vec<Diagnostic>,
    pub existing: usize,
}
impl Review {
    pub fn rejects_syntax(&self, enabled: bool) -> bool {
        enabled && self.introduced.iter().any(|d| d.fatal)
    }
}
fn hash(text: &str) -> String { format!("{:x}", Sha256::digest(text.as_bytes())) }
fn diagnostics(value: &Value) -> Result<Vec<Diagnostic>, String> {
    let array=value.as_array().ok_or("missing diagnostic array")?;
    if array.len()>MAX_DIAGNOSTICS {return Err("diagnostic count budget exceeded".into());}
    let list:Vec<Diagnostic>=serde_json::from_value(value.clone()).map_err(|e|e.to_string())?;
    for d in &list {
        if d.line==0 || d.column==0 || !matches!(d.severity.as_str(),"error"|"warning")
            || d.message.len()>32_768 || d.rule_id.as_ref().is_some_and(|s|s.len()>1024) {
            return Err("invalid diagnostic fields".into());
        }
        if d.rule_id.as_deref()==Some("linter-error") {
            return Err("validator execution failed".into());
        }
    }
    Ok(list)
}

/// Only extensions backed by an external linter/compiler in `validationWorker.cjs`
/// (`eslint`, `stylelint`, `py_compile`) need to spawn the Node worker.
/// `.json` and all Tree-sitter languages run zero-IPC in-process native review.
pub fn ecosystem_worker_supported(file_path: &str) -> bool {
    matches!(
        std::path::Path::new(file_path)
            .extension()
            .and_then(|ext| ext.to_str())
            .unwrap_or("")
            .to_ascii_lowercase()
            .as_str(),
        "js" | "cjs" | "mjs" | "css" | "py"
    )
}

pub fn is_json_path(file_path: &str) -> bool {
    std::path::Path::new(file_path)
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("json"))
}

pub fn native_review_supported(file_path: &str) -> bool {
    is_json_path(file_path) || crate::lang::Lang::from_path(std::path::Path::new(file_path)).is_some()
}

fn json_diagnostic(text: &str) -> Option<Diagnostic> {
    match serde_json::from_str::<Value>(text) {
        Ok(_) => None,
        Err(err) => Some(Diagnostic {
            line: err.line().max(1),
            column: err.column().max(1),
            severity: "error".into(),
            message: err.to_string(),
            rule_id: Some("json-syntax".into()),
            fatal: true,
        }),
    }
}

fn json_review(file_path: &str, before: &str, after: &str) -> Result<Review, String> {
    let before_diag = json_diagnostic(before);
    let after_diag = json_diagnostic(after);
    let existing = usize::from(before_diag.is_some());
    let introduced = match (before_diag, after_diag) {
        (_, None) => Vec::new(),
        (Some(b), Some(a)) if b.message == a.message => Vec::new(),
        (_, Some(a)) => vec![a],
    };
    Ok(Review {
        file_path: file_path.into(),
        before_text_hash: hash(before),
        after_text_hash: hash(after),
        supported: true,
        validator_version: "pf-validation-v1".into(),
        introduced,
        existing,
    })
}

/// Zero-subprocess native syntax review using the built-in Tree-sitter grammars.
pub fn native_review(file_path: &str, before: &str, after: &str) -> Result<Review, String> {
    use tree_sitter::{Node, Parser};
    if file_path.is_empty() || file_path.len() > 4096 || file_path.contains('\0')
        || before.len() > 8 * 1024 * 1024 || after.len() > 8 * 1024 * 1024
        || before.contains('\r') || after.contains('\r') {
        return Err("invalid validation request or budget".into());
    }
    if is_json_path(file_path) {
        return json_review(file_path, before, after);
    }
    let version = "pf-validation-v1".to_string();
    let Some(lang) = crate::lang::Lang::from_path(std::path::Path::new(file_path)) else {
        return Ok(Review {
            file_path: file_path.into(),
            before_text_hash: hash(before),
            after_text_hash: hash(after),
            supported: false,
            validator_version: version,
            introduced: Vec::new(),
            existing: 0,
        });
    };
    if lang == crate::lang::Lang::Lean {
        let before_diags = crate::lean::lex_issues(before);
        let after_diags = crate::lean::lex_issues(after);
        let existing = before_diags.len();
        let mut prev = HashMap::<(&'static str, String), usize>::new();
        for d in before_diags {
            *prev.entry((d.rule_id, d.message)).or_default() += 1;
        }
        let mut introduced = Vec::new();
        for d in after_diags {
            let key = (d.rule_id, d.message.clone());
            let count = prev.entry(key).or_default();
            if *count > 0 {
                *count -= 1;
            } else {
                introduced.push(Diagnostic {
                    line: d.line,
                    column: d.column,
                    severity: "error".into(),
                    message: d.message,
                    rule_id: Some(d.rule_id.into()),
                    fatal: true,
                });
            }
        }
        return Ok(Review {
            file_path: file_path.into(),
            before_text_hash: hash(before),
            after_text_hash: hash(after),
            supported: true,
            validator_version: version,
            introduced,
            existing,
        });
    }
    fn walk_errors(root: Node<'_>, mut on_error: impl FnMut(Node<'_>) -> bool) {
        let mut cursor = root.walk();
        loop {
            let node = cursor.node();
            if (node.is_error() || node.is_missing()) && !on_error(node) {
                return;
            }
            if node.has_error() && cursor.goto_first_child() {
                continue;
            }
            loop {
                if cursor.goto_next_sibling() {
                    break;
                }
                if !cursor.goto_parent() {
                    return;
                }
            }
        }
    }
    fn sig<'a>(node: Node<'_>, source: &'a str) -> (u16, bool, &'a [u8]) {
        (node.kind_id(), node.is_missing(), &source.as_bytes()[node.byte_range()])
    }
    let (before_src, before_lang) = crate::sfc::prepare(lang, before);
    let (after_src, after_lang) = crate::sfc::prepare(lang, after);
    let mut parser = Parser::new();
    let before_tree = crate::symbols::parse(before_lang, &before_src, &mut parser)?;
    let mut previous = HashMap::<(u16, bool, &[u8]), usize>::new();
    let mut existing = 0usize;
    if before_tree.root_node().has_error() {
        walk_errors(before_tree.root_node(), |node| {
            existing += 1;
            if before_lang == after_lang {
                *previous.entry(sig(node, &before_src)).or_default() += 1;
            }
            true
        });
    }
    let after_tree = crate::symbols::parse(after_lang, &after_src, &mut parser)?;
    let mut introduced = Vec::new();
    if after_tree.root_node().has_error() {
        walk_errors(after_tree.root_node(), |node| {
            let count = previous.entry(sig(node, &after_src)).or_default();
            if *count > 0 {
                *count -= 1;
                return true;
            }
            let pos = node.start_position();
            let message = if node.is_missing() {
                format!("Missing syntax token: {}", node.kind())
            } else {
                format!("Syntax error near `{}`", node.kind())
            };
            introduced.push(Diagnostic {
                line: pos.row + 1,
                column: pos.column + 1,
                severity: "error".into(),
                message,
                rule_id: Some("tree-sitter-syntax".into()),
                fatal: true,
            });
            introduced.len() < MAX_DIAGNOSTICS
        });
    }
    Ok(Review {
        file_path: file_path.into(),
        before_text_hash: hash(before),
        after_text_hash: hash(after),
        supported: true,
        validator_version: version,
        introduced,
        existing,
    })
}

/// `before` and `after` are exact normalized texts of the native plan.
pub fn request(file_path:&str,before:&str,after:&str)->Result<Vec<u8>,String> {
    if file_path.is_empty() || file_path.len()>4096 || file_path.contains('\0')
        || before.len()>8*1024*1024 || after.len()>8*1024*1024
        || before.contains('\r') || after.contains('\r') {
        return Err("invalid validation request or budget".into());
    }
    serde_json::to_vec(&serde_json::json!({
        "protocolVersion":1,"filePath":file_path,"before":before,"after":after,
        "beforeHash":hash(before),"afterHash":hash(after)
    })).map_err(|e|e.to_string())
}

/// Persistent NDJSON request envelope carrying a monotonic request `id`.
pub fn request_with_id(id: u64, file_path: &str, before: &str, after: &str) -> Result<Vec<u8>, String> {
    if file_path.is_empty() || file_path.len() > 4096 || file_path.contains('\0')
        || before.len() > 8 * 1024 * 1024 || after.len() > 8 * 1024 * 1024
        || before.contains('\r') || after.contains('\r')
    {
        return Err("invalid validation request or budget".into());
    }
    serde_json::to_vec(&serde_json::json!({
        "id": id, "protocolVersion": 1, "filePath": file_path, "before": before, "after": after,
        "beforeHash": hash(before), "afterHash": hash(after)
    }))
    .map_err(|e| e.to_string())
}

pub fn decode(bytes:&[u8],file_path:&str,before:&str,after:&str)->Result<Review,String> {
    if bytes.len()>MAX_RESPONSE {return Err("validation response budget exceeded".into());}
    let wire:Value=serde_json::from_slice(bytes).map_err(|e|e.to_string())?;
    if wire["ok"]!=true {return Err("validation worker failed; not a successful review".into());}
    let result=&wire["result"];
    if result["protocolVersion"]!=1 || result["validatorVersion"]!="pf-validation-v1"
        || result["filePath"].as_str()!=Some(file_path)
        || result["beforeHash"].as_str()!=Some(hash(before).as_str())
        || result["afterHash"].as_str()!=Some(hash(after).as_str()) {
        return Err("validation identity/protocol mismatch".into());
    }
    let version="pf-validation-v1".to_string();
    if result["state"]=="unsupported" {
        return Ok(Review{file_path:file_path.into(),before_text_hash:hash(before),
            after_text_hash:hash(after),supported:false,validator_version:version,introduced:vec![],existing:0});
    }
    if result["state"]!="completed" {return Err("validation did not complete".into());}
    let previous=diagnostics(&result["before"])?;
    let following=diagnostics(&result["after"])?;
    let mut remaining:HashMap<(String,Option<String>,String,bool),usize>=HashMap::new();
    let key=|d:&Diagnostic|(d.severity.clone(),d.rule_id.clone(),d.message.clone(),d.fatal);
    for d in &previous {*remaining.entry(key(d)).or_default()+=1;}
    let mut introduced=Vec::new();
    for d in following {
        let count=remaining.entry(key(&d)).or_default();
        if *count>0 {*count-=1;} else {introduced.push(d);}
    }
    Ok(Review{file_path:file_path.into(),before_text_hash:hash(before),
        after_text_hash:hash(after),supported:true,validator_version:version,introduced,existing:previous.len()})
}

/// Durable evidence is created only from an identity-checked worker review.
/// Raw hashes bind encoding/BOM/newlines; text hashes bind the analyzed content.
#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Receipt {
    receipt_version: u32,
    before_hash: String,
    after_hash: String,
    reject_new_syntax: bool,
    review: Review,
}
impl Receipt {
    pub fn bind(edit: &crate::edit_pipeline::ReadyEdit, review: &Review,
        reject_new_syntax: bool) -> Result<Self, String> {
        let receipt = Self {
            receipt_version: 1,
            before_hash: edit.plan.expected_hash.clone(),
            after_hash: edit.plan.after_hash.clone(),
            reject_new_syntax,
            review: review.clone(),
        };
        receipt.verify(&edit.path.relative, &edit.snapshot.original, &edit.plan.bytes)?;
        Ok(receipt)
    }

    pub fn verify(&self, file: &str, before: &[u8], after: &[u8]) -> Result<(), String> {
        if self.receipt_version != 1 || self.review.validator_version != "pf-validation-v1" {
            return Err("unsupported validation receipt version".into());
        }
        if self.before_hash != format!("{:x}", Sha256::digest(before))
            || self.after_hash != format!("{:x}", Sha256::digest(after)) {
            return Err("validation receipt raw snapshot mismatch".into());
        }
        let before = crate::text_snapshot::TextSnapshot::decode(before.to_vec())?;
        let after = crate::text_snapshot::TextSnapshot::decode(after.to_vec())?;
        if self.review.file_path != file
            || self.review.before_text_hash != hash(&before.text)
            || self.review.after_text_hash != hash(&after.text) {
            return Err("validation receipt path/text mismatch".into());
        }
        // An explicit unsupported worker state means "no validator for this
        // extension", not "validation failed". Its hashes are still identity
        // checked above, and decode() guarantees it carries no diagnostics.
        if self.review.rejects_syntax(self.reject_new_syntax) {
            return Err("validation receipt does not authorize this plan".into());
        }
        // Recheck deserialized diagnostic limits and fields as well.
        diagnostics(&serde_json::to_value(&self.review.introduced).map_err(|e|e.to_string())?)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn wire(before:&str,after:&str,a:Value,b:Value)->Value {
        json!({"ok":true,"result":{"protocolVersion":1,"validatorVersion":"pf-validation-v1",
            "filePath":"fixture.js","beforeHash":hash(before),"afterHash":hash(after),"state":"completed",
            "before":a,"after":b,"introduced":[]}})
    }
    fn d(line:usize,fatal:bool)->Value {
        json!({"line":line,"column":1,"severity":"error","message":"problem","ruleId":"syntax","fatal":fatal})
    }
    #[test]
    fn durable_receipt_checks_identity_policy_and_diagnostics() {
        let before = b"before";
        let after = b"after";
        let review = decode(
            &serde_json::to_vec(&wire("before", "after", json!([]), json!([]))).unwrap(),
            "fixture.js", "before", "after",
        ).unwrap();
        let receipt = Receipt {
            receipt_version: 1,
            before_hash: hash("before"),
            after_hash: hash("after"),
            reject_new_syntax: true,
            review,
        };
        let encoded = serde_json::to_vec(&receipt).unwrap();
        let recovered: Receipt = serde_json::from_slice(&encoded).unwrap();
        recovered.verify("fixture.js", before, after).unwrap();
        assert!(recovered.verify("other.js", before, after).is_err());
        assert!(recovered.verify("fixture.js", b"\xef\xbb\xbfbefore", after).is_err());
        assert!(recovered.verify("fixture.js", before, b"external").is_err());
        let mut unsupported = serde_json::to_value(&receipt).unwrap();
        unsupported["review"]["supported"] = json!(false);
        serde_json::from_value::<Receipt>(unsupported).unwrap()
            .verify("fixture.js", before, after).unwrap();
        let mut tampered = serde_json::to_value(&receipt).unwrap();
        tampered["review"]["supported"] = json!(false);
        tampered["review"]["introduced"] = json!([d(1, true)]);
        assert!(serde_json::from_value::<Receipt>(tampered).unwrap()
            .verify("fixture.js", before, after).is_err());
        let mut altered = serde_json::to_value(&receipt).unwrap();
        altered["review"]["introduced"] = json!([d(1, true)]);
        let mut rejected: Receipt = serde_json::from_value(altered).unwrap();
        assert!(rejected.verify("fixture.js", before, after).is_err());
        rejected.reject_new_syntax = false;
        rejected.verify("fixture.js", before, after).unwrap();
        rejected.review.introduced[0].line = 0;
        assert!(rejected.verify("fixture.js", before, after).is_err());
    }

    #[test]
    fn native_multiset_ignores_positions_but_not_fatal_changes() {
        let response=wire("old","new",json!([d(1,false)]),json!([d(5,false),d(8,false),d(9,true)]));
        let review=decode(&serde_json::to_vec(&response).unwrap(),"fixture.js","old","new").unwrap();
        assert!(review.supported);
        assert_eq!(review.validator_version,"pf-validation-v1");
        assert_eq!(review.existing,1);
        assert_eq!(review.introduced.len(),2);
        assert!(review.rejects_syntax(true));
        assert!(!review.rejects_syntax(false));
    }
    #[test]
    fn mismatches_failures_and_invalid_diagnostics_are_not_passes() {
        let response=wire("a","b",json!([]),json!([]));
        assert!(decode(&serde_json::to_vec(&response).unwrap(),"fixture.js","a","changed").is_err());
        assert!(decode(&serde_json::to_vec(&response).unwrap(),"fixture.json","a","b").is_err());
        assert!(request("fixture.js","a\r\n","b").is_err());
        assert!(request("","a","b").is_err());
        let input:Value=serde_json::from_slice(&request("fixture.json","{}","[]").unwrap()).unwrap();
        assert_eq!(input["filePath"],"fixture.json");
        assert_eq!(input["beforeHash"],hash("{}"));
        assert!(decode(br#"{"ok":false}"#,"fixture.js","a","b").is_err());
        let response=wire("a","b",json!([]),json!([d(0,true)]));
        assert!(decode(&serde_json::to_vec(&response).unwrap(),"fixture.js","a","b").is_err());
    }

    #[test]
    fn native_tree_sitter_review_gates_non_ecosystem_languages_without_worker() {
        let ok_rs = native_review("src/lib.rs", "pub fn a() -> i32 { 1 }\n", "pub fn a() -> i32 { 2 }\n").unwrap();
        assert!(ok_rs.supported);
        assert!(ok_rs.introduced.is_empty());
        assert!(!ok_rs.rejects_syntax(true));

        let bad_rs = native_review("src/lib.rs", "pub fn a() -> i32 { 1 }\n", "pub fn a( -> i32 {\n").unwrap();
        assert!(bad_rs.supported);
        assert!(bad_rs.rejects_syntax(true));
        assert_eq!(bad_rs.introduced[0].rule_id.as_deref(), Some("tree-sitter-syntax"));

        // Pre-existing unchanged syntax error in another function must not block unrelated valid fix.
        let keep_err = native_review(
            "src/mod.ts",
            "export const ok = 1;\nfunction broken( {\n",
            "export const ok = 2;\nfunction broken( {\n",
        ).unwrap();
        assert!(keep_err.supported);
        assert_eq!(keep_err.existing, keep_err.introduced.len() + keep_err.existing);
        assert!(!keep_err.rejects_syntax(true));

        let txt = native_review("README.md", "# a\n", "# b\n").unwrap();
        assert!(!txt.supported);
        assert!(txt.introduced.is_empty());
        assert!(ecosystem_worker_supported("app.mjs"));
        assert!(!ecosystem_worker_supported("config.json"));
        assert!(!ecosystem_worker_supported("src/lib.rs"));
        assert!(!ecosystem_worker_supported("src/view.tsx"));
    }

    #[test]
    fn native_json_review_validates_in_process_with_line_and_column() {
        assert!(native_review_supported("package.json"));
        assert!(!ecosystem_worker_supported("package.json"));
        let ok = native_review("package.json", "{\"a\": 1}\n", "{\"a\": 2}\n").unwrap();
        assert!(ok.supported);
        assert!(ok.introduced.is_empty());
        assert_eq!(ok.existing, 0);
        assert!(!ok.rejects_syntax(true));

        let bad = native_review("package.json", "{\"a\": 1}\n", "{\n  \"a\": ,\n}\n").unwrap();
        assert!(bad.supported);
        assert!(bad.rejects_syntax(true));
        assert_eq!(bad.introduced.len(), 1);
        assert_eq!(bad.introduced[0].line, 2);
        assert!(bad.introduced[0].column >= 1);
        assert_eq!(bad.introduced[0].rule_id.as_deref(), Some("json-syntax"));
        assert!(bad.introduced[0].fatal);

        let unchanged_err = native_review("broken.json", "{\"a\":", "{\"a\":").unwrap();
        assert!(unchanged_err.supported);
        assert_eq!(unchanged_err.existing, 1);
        assert!(unchanged_err.introduced.is_empty());
        assert!(!unchanged_err.rejects_syntax(true));
    }

    #[test]
    fn native_lean_review_gates_lexical_corruption_and_supports_symbol_edits() {
        assert!(native_review_supported("MyPkg/Proof.lean"));
        assert!(!ecosystem_worker_supported("MyPkg/Proof.lean"));

        let before = "namespace Demo\n/-- doc -/\ntheorem t (n : Nat) : n = n := by\n  rfl\nend Demo\n";
        let with_sorry = "namespace Demo\n/-- doc -/\ntheorem t (n : Nat) : n = n := by\n  sorry\nend Demo\n";
        let ok = native_review("Demo.lean", before, with_sorry).unwrap();
        assert!(ok.supported && !ok.rejects_syntax(true) && ok.introduced.is_empty());

        let unclosed = "namespace Demo\n/- unclosed\ntheorem t : True := trivial\nend Demo\n";
        let bad = native_review("Demo.lean", before, unclosed).unwrap();
        assert!(bad.supported && bad.rejects_syntax(true));
        assert_eq!(bad.introduced[0].rule_id.as_deref(), Some("lean-unclosed-comment"));

        // Verify native symbol-level edit works end-to-end on Lang::Lean while preserving doc comment with body=true
        let snap = crate::text_snapshot::TextSnapshot::decode(before.as_bytes().to_vec()).unwrap();
        let steps: Vec<crate::edit::Step> = serde_json::from_value(serde_json::json!([
            {"step": 1, "op": "symbol", "symbol": "Demo.t", "content": "theorem t (n : Nat) : n = n := rfl", "body": true}
        ])).unwrap();
        let plan = snap.prepare_with_language(&steps, false, crate::lang::Lang::Lean).unwrap().ok().unwrap();
        let updated = String::from_utf8(plan.bytes).unwrap();
        assert!(updated.contains("/-- doc -/"), "body=true must preserve doc comment: {updated}");
        assert!(updated.contains("theorem t (n : Nat) : n = n := rfl"));
    }
}