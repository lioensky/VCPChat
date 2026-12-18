use adblock::{request::Request, Engine};
use napi::{bindgen_prelude::AsyncTask, Env, Result, Task};
use napi_derive::napi;
use std::sync::OnceLock;

static LIVE: OnceLock<std::sync::RwLock<Engine>> = OnceLock::new();

pub struct Compile(String);
impl Task for Compile {
    type Output = Engine;
    type JsValue = bool;
    fn compute(&mut self) -> Result<Engine> {
        std::panic::catch_unwind(|| Engine::new_with_list_text(self.0.clone()))
            .map_err(|_| napi::Error::from_reason("Shield compilation failed"))
    }
    fn resolve(&mut self, _: Env, engine: Engine) -> Result<bool> {
        let lock = LIVE.get_or_init(|| std::sync::RwLock::new(Engine::default()));
        let old = std::mem::replace(&mut *lock.write().unwrap(), engine);
        std::thread::spawn(move || drop(old));
        Ok(true)
    }
}

#[napi]
pub fn compile(text: String) -> AsyncTask<Compile> {
    AsyncTask::new(Compile(text))
}

#[napi]
pub fn blocked(url: String, source: String, kind: String, method: String) -> bool {
    let Some(engine) = LIVE.get().and_then(|v| v.read().ok()) else { return false };
    Request::new(&url, &source, &kind, &method).is_ok_and(|req| {
        let hit = engine.check_network_request(&req);
        hit.should_block()
    })
}

#[napi]
pub fn selectors(url: String, classes: Vec<String>, ids: Vec<String>) -> Vec<String> {
    let Some(engine) = LIVE.get().and_then(|v| v.read().ok()) else { return vec![] };
    let mut res = engine.url_cosmetic_resources(&url);
    if !res.generichide {
        res.hide_selectors.extend(engine.hidden_class_id_selectors(classes, ids, &res.exceptions));
    }
    res.hide_selectors.into_iter().collect()
}
