//! 联邦多仓跨界协议图谱（ProjectForge V5 · 路线 2）。
//!
//! - `extract_js_boundary_edges`: 从 JS/TS AST 提取三类跨仓协议边界边：
//!   1. `http:<route>`（Express/Router 路由注册 ↔ fetch/axios 调用）
//!   2. `ws:<msg_type>`（WebSocket 消息分发 case/=== ↔ ws.send({ type })）
//!   3. `vcp-tool:<name>`（工具注册 ↔ 工具调用）
//! - `analyze_federated_impact`: 跨多个挂载根（如 `@chat`、`@tb`、`@lutra`）聚合协议边界，
//!   当一个仓库改动某个协议端点时，精准指出另一仓库中受波及的调用方/实现方文件与行号。

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

use serde::Serialize;
use serde_json::Value;
use tree_sitter::Node;

use crate::facts::types::{dfs, BoundaryEdge};
use crate::facts::DEFAULT_BRIDGE_GLOBALS;
use crate::scan::Cache;

const HTTP_REGISTER_METHODS: &[&str] = &["get", "post", "put", "delete", "patch", "all", "use"];
const WS_EVENTS_IGNORE: &[&str] = &["string", "object", "number", "boolean", "undefined", "function", "text", "json", "error"];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FederatedPeer {
    pub alias: String,
    pub path: String,
    pub side: String,
    pub line: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FederatedImpactItem {
    pub protocol: String,
    pub endpoint: String,
    pub source_alias: String,
    pub source_path: String,
    pub source_side: String,
    pub source_line: usize,
    pub peers: Vec<FederatedPeer>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FederatedImpactResult {
    pub cross_repo_impacts: Vec<FederatedImpactItem>,
    pub mounted_roots: usize,
    pub total_endpoints: usize,
}

fn node_text<'a>(src: &'a [u8], n: Node) -> &'a str {
    n.utf8_text(src).unwrap_or("")
}

fn unquote_literal(src: &[u8], n: Node) -> Option<String> {
    match n.kind() {
        "string" => {
            let t = node_text(src, n).trim();
            (t.len() >= 2).then(|| t[1..t.len() - 1].to_string())
        }
        "template_string" => {
            let t = node_text(src, n).trim();
            if t.contains("${") || t.len() < 2 {
                return None;
            }
            Some(t[1..t.len() - 1].to_string())
        }
        _ => None,
    }
}

fn extract_http_url_literal(src: &[u8], n: Node) -> Option<String> {
    if let Some(plain) = unquote_literal(src, n) {
        return Some(plain);
    }
    if n.kind() != "template_string" {
        return None;
    }
    let t = node_text(src, n).trim();
    if t.len() < 2 {
        return None;
    }
    let inner = &t[1..t.len() - 1];
    let before_q = inner.split('?').next().unwrap_or(inner);
    if !before_q.contains("${") {
        return Some(before_q.to_string());
    }
    let bytes = before_q.as_bytes();
    let mut i = 0usize;
    let mut depth = 0usize;
    let mut saw_interp = false;
    let mut candidate_slash: Option<usize> = None;
    while i < bytes.len() {
        if depth == 0 && i + 1 < bytes.len() && bytes[i] == b'$' && bytes[i + 1] == b'{' {
            depth = 1;
            saw_interp = true;
            candidate_slash = None;
            i += 2;
            continue;
        }
        if depth > 0 {
            if bytes[i] == b'{' {
                depth += 1;
            } else if bytes[i] == b'}' {
                depth -= 1;
            }
            i += 1;
            continue;
        }
        if saw_interp && bytes[i] == b'/' && candidate_slash.is_none() {
            candidate_slash = Some(i);
        }
        i += 1;
    }
    let slash = candidate_slash?;
    let tail = &before_q[slash..];
    if tail.contains("${") {
        return None;
    }
    Some(tail.to_string())
}

fn is_ws_dispatch_switch(src: &[u8], case_node: Node) -> bool {
    let Some(switch_body) = case_node.parent() else {
        return false;
    };
    let Some(switch_stmt) = switch_body.parent() else {
        return false;
    };
    if switch_stmt.kind() != "switch_statement" {
        return false;
    }
    let disc = switch_stmt
        .child_by_field_name("value")
        .map(|v| node_text(src, v).to_ascii_lowercase())
        .unwrap_or_default();
    ["type", "action", "event", "cmd", "command", "msg", "message", "ws", "socket", "opcode"]
        .iter()
        .any(|kw| disc.contains(kw))
}

fn normalize_http_path(raw: &str) -> Option<String> {
    let s = raw.trim();
    let path_part = if let Some(idx) = s.find("://") {
        let after = &s[idx + 3..];
        after.find('/').map(|i| &after[i..])?
    } else if s.starts_with('/') {
        s
    } else {
        return None;
    };
    let clean = path_part.split('?').next().unwrap_or(path_part).trim_end_matches('/');
    if clean.len() < 2 || !clean.starts_with('/') || clean.contains(' ') {
        return None;
    }
    Some(clean.to_string())
}

/// 从 JS/TS AST 提取跨仓协议边界边（http / ws / vcp-tool）。
pub fn extract_js_boundary_edges(src: &[u8], root: Node, line_offset: usize) -> Vec<BoundaryEdge> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut push = |protocol: &str, side: &str, endpoint: String, line: usize| {
        if seen.insert((protocol.to_string(), side.to_string(), endpoint.clone(), line)) {
            out.push(BoundaryEdge {
                protocol: protocol.to_string(),
                side: side.to_string(),
                endpoint,
                line,
            });
        }
    };

    dfs(root, |n| {
        let line = n.start_position().row + 1 + line_offset;
        match n.kind() {
            "call_expression" => {
                let Some(callee) = n.child_by_field_name("function") else { return; };
                let Some(args) = n.child_by_field_name("arguments") else { return; };
                let arg0 = {
                    let mut ac = args.walk();
                    let first = args.named_children(&mut ac).find(|k| k.kind() != "comment");
                    first
                };
                // 1) fetch('/api/...') 或 axios.post('/api/...')
                if callee.kind() == "identifier" && node_text(src, callee).trim() == "fetch" {
                    if let Some(a0) = arg0 {
                        if let Some(raw) = extract_http_url_literal(src, a0) {
                            if let Some(ep) = normalize_http_path(&raw) {
                                push("http", "call", ep, line);
                            }
                        }
                    }
                    return;
                }
                if callee.kind() == "member_expression" {
                    let obj = callee.child_by_field_name("object").map(|o| node_text(src, o).trim()).unwrap_or("");
                    let prop = callee.child_by_field_name("property").map(|p| node_text(src, p).trim()).unwrap_or("");
                    // Express/Router 路由注册 vs axios 客户端调用
                    if HTTP_REGISTER_METHODS.contains(&prop) {
                        if let Some(a0) = arg0 {
                            if let Some(raw) = extract_http_url_literal(src, a0) {
                                if let Some(ep) = normalize_http_path(&raw) {
                                    let is_client = obj.to_ascii_lowercase().contains("axios")
                                        || obj.to_ascii_lowercase().contains("http")
                                        || obj.to_ascii_lowercase().contains("client");
                                    push("http", if is_client { "call" } else { "register" }, ep, line);
                                }
                            }
                        }
                    }
                    // ws.send(JSON.stringify({ type: 'cancel_tool' }))
                    if prop == "send" {
                        dfs(args, |c| {
                            if c.kind() == "pair" {
                                let k = c.child_by_field_name("key").map(|x| node_text(src, x).trim()).unwrap_or("");
                                if k == "type" || k == "'type'" || k == "\"type\"" {
                                    if let Some(v) = c.child_by_field_name("value").and_then(|x| unquote_literal(src, x)) {
                                        if v.len() >= 3 && !WS_EVENTS_IGNORE.contains(&v.as_str()) {
                                            push("ws", "call", v, line);
                                        }
                                    }
                                }
                            }
                        });
                    }
                    // VCP 工具调用/注册
                    if prop == "processToolCall" || prop == "registerTool" {
                        if let Some(a0) = arg0.and_then(|x| unquote_literal(src, x)) {
                            if !a0.is_empty() {
                                push("vcp-tool", if prop == "registerTool" { "register" } else { "call" }, a0, line);
                            }
                        }
                    }
                }
            }
            // switch (msg.type) { case 'cancel_tool': ... }
            "switch_case" => {
                if is_ws_dispatch_switch(src, n) {
                    if let Some(val) = n.child_by_field_name("value").and_then(|x| unquote_literal(src, x)) {
                        if val.contains('_') && val.len() >= 4 && !WS_EVENTS_IGNORE.contains(&val.as_str()) {
                            push("ws", "register", val, line);
                        }
                    }
                }
            }
            _ => {}
        }
    });
    out
}

fn normalize_alias(raw: &str) -> String {
    let trimmed = raw.trim().trim_start_matches('@');
    format!("@{trimmed}")
}

fn parse_edges_from_value(v: &Value) -> Vec<BoundaryEdge> {
    v.get("boundaryEdges")
        .and_then(|b| serde_json::from_value::<Vec<BoundaryEdge>>(b.clone()).ok())
        .unwrap_or_default()
}

/// 跨多挂载根执行联邦协议波及分析：改动 `@alias/rel_path` 时找出另一仓库中共享同一协议端点的对端文件。
pub fn analyze_federated_impact(
    cache: &mut Cache,
    mounts: &[(String, PathBuf)],
    changed_paths: &[String],
    ignore_dirs: &[String],
    max_hits: usize,
) -> Result<FederatedImpactResult, String> {
    let bridge: Vec<String> = DEFAULT_BRIDGE_GLOBALS.iter().map(|s| s.to_string()).collect();
    // (protocol, endpoint) -> Vec<FederatedPeer>
    let mut endpoint_index: HashMap<(String, String), Vec<FederatedPeer>> = HashMap::new();
    // (alias, rel_path) -> Vec<BoundaryEdge>
    let mut file_edges: HashMap<(String, String), Vec<BoundaryEdge>> = HashMap::new();

    for (raw_alias, root) in mounts {
        let alias = normalize_alias(raw_alias);
        let facts_res = cache.facts(root, &[], ignore_dirs, &bridge)?;
        for f in &facts_res.files {
            let edges = parse_edges_from_value(&f.facts);
            if edges.is_empty() {
                continue;
            }
            let rel = f.path.replace('\\', "/");
            for e in &edges {
                endpoint_index
                    .entry((e.protocol.clone(), e.endpoint.clone()))
                    .or_default()
                    .push(FederatedPeer {
                        alias: alias.clone(),
                        path: rel.clone(),
                        side: e.side.clone(),
                        line: e.line,
                    });
            }
            file_edges.insert((alias.clone(), rel), edges);
        }
    }

    let mut impacts = Vec::new();
    let mut seen = HashSet::new();
    if changed_paths.is_empty() {
        let primary_alias = mounts.first().map(|(a, _)| normalize_alias(a));
        let mut keys: Vec<&(String, String)> = endpoint_index.keys().collect();
        keys.sort();
        let mut candidates: Vec<(bool, FederatedImpactItem)> = Vec::new();
        for key in keys {
            let Some(all_peers) = endpoint_index.get(key) else { continue; };
            let distinct_aliases: HashSet<&str> = all_peers.iter().map(|p| p.alias.as_str()).collect();
            if distinct_aliases.len() < 2 {
                continue;
            }
            let mut sorted_peers = all_peers.clone();
            sorted_peers.sort_by(|a, b| (&a.alias, &a.path, a.line).cmp(&(&b.alias, &b.path, b.line)));
            let preferred_alias = primary_alias
                .as_deref()
                .filter(|pa| sorted_peers.iter().any(|p| p.alias == *pa))
                .unwrap_or(sorted_peers[0].alias.as_str())
                .to_string();
            let other_sides: HashSet<&str> = sorted_peers
                .iter()
                .filter(|p| p.alias != preferred_alias)
                .map(|p| p.side.as_str())
                .collect();
            let anchor = sorted_peers
                .iter()
                .find(|p| p.alias == preferred_alias && other_sides.iter().any(|s| *s != p.side.as_str()))
                .or_else(|| sorted_peers.iter().find(|p| p.alias == preferred_alias))
                .unwrap_or(&sorted_peers[0])
                .clone();
            let mut cross_peers: Vec<FederatedPeer> = sorted_peers
                .into_iter()
                .filter(|p| p.alias != anchor.alias)
                .collect();
            if cross_peers.is_empty() {
                continue;
            }
            cross_peers.sort_by_key(|p| if p.side != anchor.side { 0 } else { 1 });
            let is_complementary = cross_peers.iter().any(|p| p.side != anchor.side);
            candidates.push((
                is_complementary,
                FederatedImpactItem {
                    protocol: key.0.clone(),
                    endpoint: key.1.clone(),
                    source_alias: anchor.alias,
                    source_path: anchor.path,
                    source_side: anchor.side,
                    source_line: anchor.line,
                    peers: cross_peers,
                },
            ));
        }
        candidates.sort_by(|(comp_a, a), (comp_b, b)| {
            comp_b
                .cmp(comp_a)
                .then_with(|| (&a.protocol, &a.endpoint).cmp(&(&b.protocol, &b.endpoint)))
        });
        impacts.extend(candidates.into_iter().take(max_hits).map(|(_, item)| item));
    } else {
        'outer: for raw_changed in changed_paths {
            let norm = raw_changed.trim().replace('\\', "/");
            let (src_alias, src_rel) = if let Some(rest) = norm.strip_prefix('@') {
                match rest.find('/') {
                    Some(idx) => (format!("@{}", &rest[..idx]), rest[idx + 1..].to_string()),
                    None => continue,
                }
            } else if let Some((first_alias, _)) = mounts.first() {
                (normalize_alias(first_alias), norm)
            } else {
                continue;
            };
            let Some(edges) = file_edges.get(&(src_alias.clone(), src_rel.clone())) else {
                continue;
            };
            for e in edges {
                let key = (e.protocol.clone(), e.endpoint.clone());
                let Some(all_peers) = endpoint_index.get(&key) else { continue; };
                let cross_peers: Vec<FederatedPeer> = all_peers
                    .iter()
                    .filter(|p| p.alias != src_alias)
                    .cloned()
                    .collect();
                if cross_peers.is_empty() {
                    continue;
                }
                if !seen.insert((src_alias.clone(), src_rel.clone(), e.protocol.clone(), e.endpoint.clone())) {
                    continue;
                }
                impacts.push(FederatedImpactItem {
                    protocol: e.protocol.clone(),
                    endpoint: e.endpoint.clone(),
                    source_alias: src_alias.clone(),
                    source_path: src_rel.clone(),
                    source_side: e.side.clone(),
                    source_line: e.line,
                    peers: cross_peers,
                });
                if impacts.len() >= max_hits {
                    break 'outer;
                }
            }
        }
    }

    Ok(FederatedImpactResult {
        cross_repo_impacts: impacts,
        mounted_roots: mounts.len(),
        total_endpoints: endpoint_index.len(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn detects_cross_repo_http_and_ws_impacts_between_toolbox_and_chat() {
        let tb_dir = tempfile::tempdir().unwrap();
        let chat_dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(tb_dir.path().join("Plugin/VCPTavern")).unwrap();
        fs::create_dir_all(chat_dir.path().join("modules/net")).unwrap();

        fs::write(
            tb_dir.path().join("Plugin/VCPTavern/routes.js"),
            r#"
app.post('/vcptavern/simulate', handleSim);
function onMsg(msg) {
    switch (msg.type) {
        case 'cancel_tool': return stop();
    }
}
"#,
        )
        .unwrap();

        fs::write(
            chat_dir.path().join("modules/net/client.js"),
            r#"
async function runSim() {
    return fetch('http://127.0.0.1:6005/vcptavern/simulate');
}
function cancel(ws) {
    ws.send(JSON.stringify({ type: 'cancel_tool', id: 1 }));
}
"#,
        )
        .unwrap();

        let mut cache = Cache::default();
        let mounts = vec![
            ("@tb".to_string(), tb_dir.path().to_path_buf()),
            ("@chat".to_string(), chat_dir.path().to_path_buf()),
        ];
        let res = analyze_federated_impact(
            &mut cache,
            &mounts,
            &["@tb/Plugin/VCPTavern/routes.js".to_string()],
            &[],
            16,
        )
        .unwrap();
        assert_eq!(res.mounted_roots, 2);
        assert!(res.cross_repo_impacts.iter().any(|i| i.protocol == "http" && i.endpoint == "/vcptavern/simulate" && i.source_line == 2 && i.peers.iter().any(|p| p.alias == "@chat")));
        assert!(res.cross_repo_impacts.iter().any(|i| i.protocol == "ws" && i.endpoint == "cancel_tool" && i.source_line == 5 && i.peers.iter().any(|p| p.alias == "@chat")));
    }

    #[test]
    fn supports_template_url_empty_overview_and_switch_precision() {
        let tb_dir = tempfile::tempdir().unwrap();
        let chat_dir = tempfile::tempdir().unwrap();
        fs::write(
            tb_dir.path().join("server.js"),
            "app.get('/api/v5/ping', ok);\nfunction errHandle(err){ switch(err.code){ case 'bad_token': return 1; } }\n",
        )
        .unwrap();
        fs::write(
            chat_dir.path().join("client.js"),
            "async function ping(baseUrl, ts){ return fetch(`${baseUrl}/api/v5/ping?ts=${ts}`); }\nfunction sendBad(ws){ ws.send(JSON.stringify({ type: 'bad_token' })); }\n",
        )
        .unwrap();

        let mut cache = Cache::default();
        let mounts = vec![
            ("@self".to_string(), chat_dir.path().to_path_buf()),
            ("@tb".to_string(), tb_dir.path().to_path_buf()),
        ];
        let overview = analyze_federated_impact(&mut cache, &mounts, &[], &[], 16).unwrap();
        assert_eq!(overview.cross_repo_impacts.len(), 1, "空 changed_paths 应全览跨仓共享端点且过滤非 WS switch");
        let item = &overview.cross_repo_impacts[0];
        assert_eq!(item.protocol, "http");
        assert_eq!(item.endpoint, "/api/v5/ping");
        assert_eq!(item.source_alias, "@self");
        assert_eq!(item.source_line, 1);
        assert_eq!(item.peers[0].alias, "@tb");
    }

    #[test]
    fn overview_prioritizes_complementary_call_register_over_same_side() {
        let tb_dir = tempfile::tempdir().unwrap();
        let chat_dir = tempfile::tempdir().unwrap();
        fs::write(
            tb_dir.path().join("server.js"),
            "app.get('/a_dup', h1);\napp.get('/z_real', h2);\n",
        )
        .unwrap();
        fs::write(
            chat_dir.path().join("client.js"),
            "app.get('/a_dup', h1);\nasync function go(){ return fetch('/z_real'); }\n",
        )
        .unwrap();

        let mut cache = Cache::default();
        let mounts = vec![
            ("@self".to_string(), chat_dir.path().to_path_buf()),
            ("@tb".to_string(), tb_dir.path().to_path_buf()),
        ];
        let overview = analyze_federated_impact(&mut cache, &mounts, &[], &[], 1).unwrap();
        assert_eq!(overview.cross_repo_impacts.len(), 1);
        assert_eq!(overview.cross_repo_impacts[0].endpoint, "/z_real");
        assert_eq!(overview.cross_repo_impacts[0].source_side, "call");
        assert_eq!(overview.cross_repo_impacts[0].peers[0].side, "register");
    }
}
