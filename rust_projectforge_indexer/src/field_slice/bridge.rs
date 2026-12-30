//! One host-selected static edge per solve. No graph discovery or execution here.
use super::*;

#[derive(Deserialize)]
pub struct Anchor {
    path: String,
    version: String,
    start: usize,
    end: usize,
}

#[derive(Deserialize)]
pub(super) struct Caller {
    call: Anchor,
    parameter: Anchor,
    argument: Anchor,
    index: usize,
}

#[derive(Deserialize)]
pub struct Exposure {
    global: String,
    api: String,
    order: Option<Vec<usize>>,
    rest: Option<usize>,
    support: Option<Vec<Anchor>>,
}

fn finite_key(key: Site<'_>, api: &str, depth: usize) -> Option<bool> {
    if depth > 4 { return None; }
    if let Some(name) = key.quoted() { return Some(name == api); }
    if key.kind() != "ternary_expression" { return None; }
    let a = finite_key(key.field("consequence")?, api, depth + 1)?;
    let b = finite_key(key.field("alternative")?, api, depth + 1)?;
    Some(a || b)
}

#[derive(Deserialize)]
pub struct Bridge {
    pub exposure: Option<Exposure>,
    pub channel: String,
    pub request: bool,
    pub call: Anchor,
    pub handler: Anchor,
    pub route: Option<Anchor>,
}

#[derive(Clone)]
pub(super) struct Crossing<'a> {
    pub call: Site<'a>,
    pub function: Site<'a>,
    pub args: Vec<Site<'a>>,
    pub request: bool,
}

// Preserve unbound static candidates, but don't infer Electron from a local mock.
fn ipc_receiver(call: Site<'_>, name: &str) -> bool {
    let Some(id) = call.field("function").and_then(|f| f.field("object")) else { return false; };
    if id.kind() != "identifier" || id.text() != name { return false; }
    binding::unshadowed_except(id, name, Some(&|decl, d| {
        if decl.kind() == "import_statement" {
            return decl.field("source").and_then(Site::quoted) == Some("electron")
                && !decl.text().starts_with("import type")
                && decl.children().into_iter().filter(|s| s.kind() == "import_clause")
                    .flat_map(Site::children).filter(|s| s.kind() == "named_imports")
                    .flat_map(Site::children).any(|s| s.kind() == "import_specifier" && s.text() == name);
        }
        if decl.kind() != "lexical_declaration" || !decl.text().starts_with("const")
            || d.loc().end > id.loc().start { return false; }
        let Some(value) = d.field("value") else { return false; };
        let required = |v: Site<'_>| v.kind() == "call_expression"
            && v.field("function").is_some_and(|f| f.text() == "require"
                && binding::unshadowed_except(f, "require", Some(&|_, _| false)))
            && v.field("arguments").and_then(|a| a.single().ok()).and_then(Site::quoted) == Some("electron");
        d.field("name").is_some_and(|pat| match pat.kind() {
            "object_pattern" => pat.children().iter().any(|k| k.kind()=="shorthand_property_identifier_pattern" && k.text()==name) && required(value),
            "identifier" => value.kind()=="member_expression" && value.field("property").is_some_and(|s|s.text()==name)
                && value.field("object").is_some_and(required),
            _ => false,
        })
    }))
}

fn arguments(call: Site<'_>) -> ResultAt<'_, Vec<Site<'_>>> {
    let args = call.get("arguments")?.children();
    if args.iter().any(|a| a.kind() == "spread_element") {
        return Err(call.gap("spread_args", "fixed IPC arguments"));
    }
    Ok(args)
}

impl<'a, 'env> Query<'a, 'env> {
    fn endpoint(&mut self, a: &Anchor, at: Loc<'a>) -> Expr<'a> {
        let root = self.load(&a.path, at)?;
        let gap = root.gap("bridge_snapshot", "matching raw SHA and exact call range");
        if self.versions.get(root.file) != Some(&a.version) || a.start >= a.end || a.end > root.src.len() {
            return Err(gap);
        }
        let n = root.node.named_descendant_for_byte_range(a.start, a.end).ok_or(gap)?;
        if n.kind() != "call_expression" || n.byte_range() != (a.start..a.end) { return Err(gap); }
        Ok(root.with(n))
    }

    // One explicit lexical call hypothesis, not an observed invocation. Never guess an owner.
    pub(super) fn resume(&mut self, spec: &Caller, root: Site<'a>, leaf: Site<'a>) -> Expr<'a> {
        let gap = leaf.gap("caller_context", "direct consumer in the selected parameter's function");
        let owner = crate::code_unit::ancestors(leaf.node).find(|n| binding::is_fn_kind(n.kind())).ok_or(gap)?;
        let function = root.with(owner);
        if !function.get("body")?.node.byte_range().contains(&leaf.loc().start) { return Err(gap); }
        let params = function.field("parameters").map(|p| p.children())
            .unwrap_or_else(|| function.field("parameter").into_iter().collect());
        let param = *params.get(spec.index).ok_or(gap)?;
        let matches = |a: &Anchor, s: Site<'a>| a.path == s.file && s.node.byte_range() == (a.start..a.end);
        if !matches(&spec.parameter,param) || self.versions.get(root.file) != Some(&spec.parameter.version) { return Err(gap); }
        let call = self.endpoint(&spec.call, root.loc())?;
        let args = arguments(call)?;
        if !args.get(spec.index).is_some_and(|&arg| matches(&spec.argument,arg)) || spec.argument.version != spec.call.version { return Err(gap); }
        self.step("caller-frame", call)?;
        self.frames.push(Frame { function, args });
        Ok(Site { frame:self.frames.len(), ..root })
    }

    pub(super) fn attach(&mut self, spec: &Bridge, root: Site<'a>, off: usize) -> Expr<'a> {
        let call = self.endpoint(&spec.call, root.loc())?;
        let registration = self.endpoint(&spec.handler, root.loc())?;
        let invoke = match &spec.route {
            Some(route) => self.endpoint(route, root.loc())?,
            None => call,
        };
        let gap = call.gap("bridge_shape", "plain invoke, inline handler and fixed slots");
        let reg = arguments(registration)?;
        let rest=spec.exposure.as_ref().and_then(|v|v.rest);
        let sent = if rest.is_some() { invoke.get("arguments")?.children() } else { arguments(invoke)? };
        let channel = Some(spec.channel.as_str());
        if registration.get("function")?.text() != "ipcMain.handle" || reg.len() != 2
            || reg[0].quoted() != channel || invoke.get("function")?.text() !=
                (if spec.exposure.as_ref().is_some_and(|v| v.support.is_some()) { "invoke" } else { "ipcRenderer.invoke" })
            || sent.first().copied().and_then(Site::quoted) != channel { return Err(gap); }
        if !ipc_receiver(registration, "ipcMain") {
            return Err(registration.gap("bridge_binding", "unshadowed ipcMain or Electron import"));
        }
        if !spec.exposure.as_ref().is_some_and(|v| v.support.is_some()) && !ipc_receiver(invoke, "ipcRenderer") {
            return Err(invoke.gap("bridge_binding", "unshadowed ipcRenderer or Electron import"));
        }
        let function = reg[1];
        if !matches!(function.kind(), "arrow_function" | "function_expression") { return Err(gap); }
        let params = function.field("parameters").map(|p| p.children())
            .unwrap_or_else(|| function.field("parameter").into_iter().collect());
        if params.iter().enumerate().any(|(i,p)| p.kind() != "identifier" &&
            !(i > 0 && p.kind() == "assignment_pattern" && p.field("left").is_some_and(|l| l.kind()=="identifier"))) {
            return Err(gap);
        }
        // An arguments node is deliberately opaque: event is supplied by Electron, not the caller.
        let mut args = vec![registration.get("arguments")?];
        if spec.route.is_some() {
            let expected = spec.exposure.as_ref().ok_or(gap)?;
            let callee = call.get("function")?;
            match callee.kind() {
                "member_expression" if callee.get("property")?.text() == expected.api => (),
                "subscript_expression" if finite_key(callee.get("index")?, &expected.api, 0) == Some(true) => (),
                _ => return Err(gap),
            }
            let receiver = callee.get("object")?;
            let access = if receiver.kind()=="identifier" {
                match binding::resolve_ident(self, receiver) {
                    Ok((_,binding::Target::Value(v))) => v,
                    _ => return Err(receiver.gap("bridge_binding", "unambiguous global alias")),
                }
            } else { receiver };
            if access.kind() != "member_expression" || access.get("property")?.text() != expected.global { return Err(gap); }
            let global = access.get("object")?;
            if !matches!(global.text(), "window" | "globalThis") || !binding::is_unshadowed_ident(global,global.text()) {
                return Err(global.gap("bridge_binding", "unshadowed global"));
            }
            let actual = arguments(call)?;
            if let Some(support) = &expected.support {
                // Host validated the AST adapter. Recheck every supporting snapshot, not just the descriptor.
                if rest.is_some() || support.len() != 3 || expected.order.is_some() || sent[1..].iter().any(|v| v.quoted().is_none()) { return Err(gap); }
                for a in support {
                    let doc = self.load(&a.path, invoke.loc())?;
                    if self.versions.get(doc.file) != Some(&a.version) || a.start >= a.end || a.end > doc.src.len() ||
                        !doc.node.named_descendant_for_byte_range(a.start,a.end).is_some_and(|n| n.byte_range()==(a.start..a.end)) {
                        return Err(doc.gap("bridge_snapshot", "matching declaration helper"));
                    }
                }
                let parent = |s:Site<'a>| s.node.parent().map(|n| s.with(n)).ok_or(gap);
                let mut pair = parent(invoke)?;
                if pair.kind()=="member_expression" && pair.get("property")?.text()=="roles" { pair=parent(parent(pair)?)?; }
                if pair.kind()!="pair" || pair.get("key")?.text()!=expected.api { return Err(gap); }
                args.extend(actual.into_iter().take(sent.len()-1));
            } else {
                let arrow = invoke.node.parent().map(|n| invoke.with(n)).ok_or(gap)?;
                if arrow.kind() != "arrow_function" || arrow.get("body")?.loc() != invoke.loc() { return Err(gap); }
                let slots = arrow.field("parameters").map(|p| p.children())
                    .unwrap_or_else(|| arrow.field("parameter").into_iter().collect());
                let head = if let Some(i)=rest {
                    if i>=slots.len() || i+1!=slots.len() || slots[i].kind()!="rest_pattern" || sent.len()<2 || sent.last().unwrap().kind()!="spread_element" { return Err(gap); }
                    i
                } else { slots.len() };
                if slots[..head].iter().any(|p| p.kind()!="identifier") { return Err(gap); }
                let mut order=Vec::new();
                let end=sent.len()-usize::from(rest.is_some());
                for a in &sent[1..end] {
                    if a.kind()!="identifier" { return Err(gap); }
                    let i=slots.iter().position(|p| p.text()==a.text()).ok_or(gap)?;
                    order.push(i);
                    args.push(*actual.get(i).ok_or_else(|| call.gap("missing_argument", "explicit forwarded argument"))?);
                }
                if let Some(i)=rest {
                    self.frames.push(Frame{function:arrow,args:actual.clone()});
                    let expanded=self.forwarded_args(Site{frame:self.frames.len(),..invoke})?;
                    if expanded.len()<end {return Err(gap);}
                    args.extend_from_slice(&expanded[end..]);
                    order.extend(i..actual.len());
                }
                if expected.order.as_ref().is_some_and(|o| o!=&order) ||
                    (expected.order.is_none() && !order.iter().copied().eq(0..slots.len())) { return Err(gap); }
            }
        } else {
            args.extend_from_slice(&sent[1..]);
        }
        self.crossing = Some(Crossing { call, function, args: args.clone(), request: spec.request });
        if spec.request {
            let body = function.get("body")?;
            if root.file != function.file || !body.node.byte_range().contains(&off) { return Err(gap); }
            self.frames.push(Frame { function, args });
            Ok(Site { frame: self.frames.len(), ..root })
        } else {
            Ok(root)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn anchor(path: &str, src: &str, text: &str) -> Anchor {
        let start = src.find(text).unwrap();
        Anchor { path:path.into(), start, end:start+text.len(), version:format!("{:x}", Sha256::digest(src.as_bytes())) }
    }
    fn sample(tail: &str, request: bool, stale: bool) -> Value {
        let call = "ipcRenderer.invoke('save', {base: 12})";
        let page = format!("\u{feff}// 鲸\r\nconst r = {call}; {tail}");
        let main = "ipcMain.handle('save', async (event, opts) => { const x = opts.base; if(x) return {ok:true}; return {ok:false,error:'oops'}; })";
        let mut b = Bridge { exposure:None, channel:"save".into(), request, call:anchor("p.js", &page, call), handler:anchor("m.js",main,main), route:None };
        if stale { b.call.version.clear(); }
        let req = SliceRequest { files:BTreeMap::from([("p.js".into(),page.clone()),("m.js".into(),main.into())]),
            entry:if request {"m.js"} else {"p.js"}.into(), offset:if request {main.find("base")} else {page.rfind("error")}, ..Default::default() };
        analyze_with_bridge(req,None,None,Some(b),None)
    }
    #[test]
    fn ipc_response_is_awaited_and_guarded() {
        for (tail,expected) in [("if (!v.ok) v.error;","present"),("if (v.ok) v.error;","absent"),("v.error;","unknown")] {
            let r=sample(&format!("const v = await r; {tail}"),false,false);
            assert_eq!(r["presence"],expected,"{r}");
            assert_eq!(r["bridgeUsed"],true,"{r}");
        }
        assert_eq!(sample("r.error;",false,false)["stop"]["reason"],"async_promise");
    }
    #[test]
    fn ipc_request_skips_event_and_rejects_stale() {
        let r=sample("",true,false);
        assert_eq!(r["source"]["file"],"p.js","{r}");
        assert_eq!(r["bridgeUsed"],true,"{r}");
        assert_eq!(sample("",true,true)["stop"]["reason"],"bridge_snapshot");
    }
}
