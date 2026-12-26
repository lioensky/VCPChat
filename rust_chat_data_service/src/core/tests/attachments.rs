//! 附件库：上传、下载、缩略图，以及“上传 → 提交引用它的消息 → 请求里带着图”的整条路。

use axum::http::{HeaderMap, Request};
use base64::Engine;
use tower::ServiceExt;

use super::*;

const PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

fn bytes_of(base64: &str) -> Vec<u8> {
    base64::engine::general_purpose::STANDARD.decode(base64).unwrap()
}

fn encoded(name: &str) -> String {
    name.bytes().map(|byte| format!("%{byte:02X}")).collect()
}

struct Answer {
    status: StatusCode,
    headers: HeaderMap,
    body: Vec<u8>,
}

impl Answer {
    fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap_or_else(|_| panic!("不是 JSON：{}", String::from_utf8_lossy(&self.body)))
    }

    fn code(&self) -> (u16, String) {
        (self.status.as_u16(), self.json()["error"]["code"].as_str().unwrap_or_default().to_owned())
    }

    fn header(&self, name: &str) -> &str {
        self.headers.get(name).map_or("", |value| value.to_str().unwrap())
    }
}

impl Rig {
    async fn call(&self, request: Request<Body>) -> Answer {
        let response = command_routes().with_state(self.core.clone()).oneshot(request).await.unwrap();
        let (parts, body) = response.into_parts();
        Answer { status: parts.status, headers: parts.headers, body: axum::body::to_bytes(body, usize::MAX).await.unwrap().to_vec() }
    }

    async fn upload(&self, name: &str, kind: &str, bytes: &[u8]) -> Answer {
        let mut request = Request::post(format!("/v1/chat/attachments?name={}", encoded(name)));
        if !kind.is_empty() {
            request = request.header("content-type", kind);
        }
        self.call(request.body(Body::from(bytes.to_vec())).unwrap()).await
    }

    async fn fetch(&self, id: &str, headers: &[(&str, &str)]) -> Answer {
        let mut request = Request::get(format!("/v1/chat/attachments/{id}"));
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        self.call(request.body(Body::empty()).unwrap()).await
    }

    /// 附件库里的文件名；临时文件与缩略图目录也算，留下了就看得见。
    fn stored(&self) -> Vec<String> {
        let mut names: Vec<String> =
            std::fs::read_dir(self.core.attachments.dir()).into_iter().flatten().map(|entry| entry.unwrap().file_name().into_string().unwrap()).collect();
        names.sort();
        names
    }
}

fn picture(width: u32, height: u32) -> Vec<u8> {
    // 左半透明、右半不透明的红：缩略图里透明处应垫白。
    let pixels = image::RgbaImage::from_fn(width, height, |x, _| image::Rgba([255, 0, 0, if x < width / 2 { 0 } else { 255 }]));
    let mut out = std::io::Cursor::new(Vec::new());
    pixels.write_to(&mut out, image::ImageFormat::Png).unwrap();
    out.into_inner()
}

#[tokio::test(flavor = "multi_thread")]
async fn uploads_are_stored_exactly_as_the_desktop_stores_them() {
    let rig = rig().await;
    let fixture: Value = serde_json::from_str(include_str!("../../../tests/fixtures/attachment-parity.json")).unwrap();
    let store = rig.core.attachments.dir().to_string_lossy().trim_start_matches(r"\\?\").to_owned();
    let mut names = std::collections::BTreeSet::new();
    for item in fixture["cases"].as_array().unwrap() {
        let (name, bytes) = (item["name"].as_str().unwrap(), bytes_of(item["bytesBase64"].as_str().unwrap()));
        let answer = rig.upload(name, item["typeHint"].as_str().unwrap(), &bytes).await;
        assert_eq!(answer.status, StatusCode::OK, "{name}: {}", String::from_utf8_lossy(&answer.body));
        let attachment = answer.json()["attachment"].clone();
        let data = &attachment["_fileManagerData"];
        for key in ["id", "internalFileName", "type", "size", "hash"] {
            assert_eq!(data[key], item["expect"][key], "{name} {key}");
        }
        let file = data["internalFileName"].as_str().unwrap();
        let location = format!("file://{}", std::path::Path::new(&store).join(file).display());
        assert_eq!((&data["name"], &data["internalPath"]), (&json!(name), &json!(location)));
        assert_eq!(std::fs::read(rig.core.attachments.dir().join(file)).unwrap(), bytes);
        // storeFile 的字段与次序。
        let raw = String::from_utf8(answer.body.clone()).unwrap();
        let object = &raw[raw.find("\"_fileManagerData\":{").unwrap()..];
        let places: Vec<usize> = fixture["keys"].as_array().unwrap().iter().map(|key| object.find(&format!("\"{}\":", key.as_str().unwrap())).unwrap()).collect();
        assert!(places.windows(2).all(|pair| pair[0] < pair[1]), "{raw}");
        assert_eq!(data.as_object().unwrap().len(), places.len());
        assert!(data["createdAt"].as_u64().unwrap() > 1_600_000_000_000);
        assert_eq!((&data["imageFrames"], &data["pdfMeta"]), (&Value::Null, &Value::Null));
        // 消息里的那一层与窗口的写法相同。
        let outer = json!({ "type": data["type"], "src": location, "name": name, "size": data["size"], "_fileManagerData": data });
        assert_eq!(attachment, outer);
        // 正文不在这里取：桌面端会取的，答复里照实说。
        assert_eq!(data["extractedText"], Value::Null);
        let wanted = if item["desktopExtractedText"].is_null() { "notApplicable" } else { "notExtracted" };
        assert_eq!(answer.json()["textExtraction"], wanted, "{name}");
        names.insert(file.to_lowercase());
    }
    let stored: std::collections::BTreeSet<String> = rig.stored().iter().map(|name| name.to_lowercase()).collect();
    assert_eq!(stored, names, "库里只有“哈希 + 扩展名”的文件，没有留下临时文件");
}

#[tokio::test(flavor = "multi_thread")]
async fn identical_bytes_are_stored_once_even_when_uploaded_at_the_same_time() {
    let rig = rig().await;
    let bytes = picture(64, 64);
    let first = rig.upload("a.png", "image/png", &bytes).await.json();
    assert_eq!(first["existing"], false);
    let again = rig.upload("别的名字.png", "image/png", &bytes).await.json();
    assert_eq!(again["existing"], true);
    assert_eq!(again["attachment"]["src"], first["attachment"]["src"]);
    assert_eq!(again["attachment"]["name"], "别的名字.png");
    assert_eq!(rig.stored().len(), 1);

    let other = picture(65, 64);
    let answers = futures::future::join_all((0..12).map(|_| rig.upload("b.png", "image/png", &other))).await;
    let sources: std::collections::BTreeSet<String> = answers
        .iter()
        .map(|answer| {
            assert_eq!(answer.status, StatusCode::OK, "{}", String::from_utf8_lossy(&answer.body));
            answer.json()["attachment"]["src"].as_str().unwrap().to_owned()
        })
        .collect();
    assert_eq!(sources.len(), 1);
    let stored = rig.stored();
    assert_eq!(stored.len(), 2, "{stored:?}");
    let hash = sha256_hex(&other);
    assert_eq!(std::fs::read(rig.core.attachments.dir().join(format!("{hash}.png"))).unwrap(), other);
}

#[tokio::test(flavor = "multi_thread")]
async fn uploads_beyond_the_cap_are_refused_and_leave_nothing_behind() {
    let rig = rig().await;
    assert_eq!(super::super::attachments::MAX_UPLOAD_BYTES, 64 * 1024 * 1024);
    rig.core.attachments.set_limit(1000);
    // 声明的长度就超了：不必收。
    let announced = rig.upload("big.bin", "", &[7; 1001]).await;
    assert_eq!(announced.code(), (413, "PAYLOAD_TOO_LARGE".into()));
    // 不声明长度、分块传来的：收到超出为止。
    let chunks = futures::stream::iter((0..5).map(|_| Ok::<_, std::io::Error>(vec![7_u8; 300])));
    let request = Request::post("/v1/chat/attachments?name=big.bin").body(Body::from_stream(chunks)).unwrap();
    assert_eq!(rig.call(request).await.code(), (413, "PAYLOAD_TOO_LARGE".into()));
    assert_eq!(rig.stored(), Vec::<String>::new());
    assert_eq!(rig.upload("fits.bin", "", &[7; 1000]).await.status, StatusCode::OK);
    assert_eq!(rig.upload("empty.bin", "", &[]).await.code(), (400, "INVALID_REQUEST".into()));
    assert_eq!(rig.stored().len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_declared_image_must_match_its_bytes() {
    let rig = rig().await;
    let (png, jpeg) = (bytes_of(PNG), [&[0xff, 0xd8, 0xff, 0xe0][..], &[0; 30]].concat());
    let mismatch = |answer: Answer| assert_eq!(answer.code(), (415, "TYPE_MISMATCH".into()));
    mismatch(rig.upload("a.png", "image/png", &jpeg).await);
    mismatch(rig.upload("a.jpg", "image/jpeg", b"<html>not an image at all</html>").await);
    // 类型由扩展名补出来的也一样。
    mismatch(rig.upload("a.png", "", b"plain text pretending").await);
    mismatch(rig.upload("a.svg", "image/svg+xml", &png).await);
    assert_eq!(rig.upload("a.png", "not a type", &png).await.code(), (400, "INVALID_REQUEST".into()));
    assert_eq!(rig.stored(), Vec::<String>::new());
    // 别名与认不出文件头的图片类型照收；不是图片的类型不看文件头。
    for (name, kind, bytes) in [("a.jpg", "image/jpg", &jpeg[..]), ("a.heic", "image/heic", b"\0\0\0\x18ftypheic".as_slice()), ("a.txt", "text/plain", &png[..])] {
        assert_eq!(rig.upload(name, kind, bytes).await.status, StatusCode::OK, "{name}");
    }
    // 查询参数里的类型优先于请求头。
    let request = Request::post("/v1/chat/attachments?name=q.png&type=image%2Fpng").header("content-type", "application/octet-stream");
    let answer = rig.call(request.body(Body::from(png)).unwrap()).await;
    assert_eq!(answer.json()["attachment"]["type"], "image/png");
}

#[tokio::test(flavor = "multi_thread")]
async fn names_are_validated_and_may_come_percent_encoded_in_a_header() {
    let rig = rig().await;
    for bad in ["../a.png", "a/b.png", "a\\b.png", "..", "C:a.png", "a.png\r\nx", "a.", "a.p g", "a.<b>"] {
        assert_eq!(rig.upload(bad, "", b"x").await.code(), (400, "INVALID_REQUEST".into()), "{bad:?}");
    }
    let nameless = rig.call(Request::post("/v1/chat/attachments").body(Body::from("x")).unwrap()).await;
    assert_eq!(nameless.code(), (400, "INVALID_REQUEST".into()));
    let post = |name: &str| Request::post("/v1/chat/attachments").header("x-attachment-name", name).body(Body::from("x")).unwrap();
    for bad in ["%E5%9B", "%zz.txt", "..%2Fa.txt"] {
        assert_eq!(rig.call(post(bad)).await.code(), (400, "INVALID_REQUEST".into()), "{bad}");
    }
    assert_eq!(rig.stored(), Vec::<String>::new());
    let named = rig.call(post("%E7%AC%94%E8%AE%B0%20v2.TXT")).await.json();
    assert_eq!(named["attachment"]["name"], "笔记 v2.TXT");
    assert!(named["attachment"]["src"].as_str().unwrap().ends_with(&format!("{}.TXT", sha256_hex(b"x"))));
}

#[tokio::test(flavor = "multi_thread")]
async fn downloads_stream_with_type_length_etag_and_ranges() {
    let rig = rig().await;
    let bytes: Vec<u8> = [&bytes_of(PNG)[..], &(0..=255).collect::<Vec<u8>>()].concat();
    let hash = sha256_hex(&bytes);
    assert_eq!(rig.upload("p.png", "image/png", &bytes).await.status, StatusCode::OK);
    let tag = format!("\"{hash}\"");

    let whole = rig.fetch(&hash, &[]).await;
    assert_eq!((whole.status, &whole.body), (StatusCode::OK, &bytes));
    assert_eq!((whole.header("content-type"), whole.header("etag"), whole.header("accept-ranges")), ("image/png", tag.as_str(), "bytes"));
    assert_eq!(whole.header("content-length"), bytes.len().to_string());
    assert_eq!(whole.header("x-content-type-options"), "nosniff");
    // 带扩展名（internalFileName）也认。
    assert_eq!(rig.fetch(&format!("{hash}.png"), &[]).await.body, bytes);
    assert_eq!(rig.fetch(&format!("{hash}.jpg"), &[]).await.code(), (404, "NOT_FOUND".into()));

    let last = bytes.len() - 1;
    for (range, first, end) in [("bytes=0-9", 0, 9), ("bytes=100-", 100, last), ("bytes=-16", last - 15, last), ("bytes=300-99999", 300, last)] {
        let part = rig.fetch(&hash, &[("range", range)]).await;
        assert_eq!((part.status, &part.body[..]), (StatusCode::PARTIAL_CONTENT, &bytes[first..=end]), "{range}");
        assert_eq!(part.header("content-range"), format!("bytes {first}-{end}/{}", bytes.len()));
        assert_eq!(part.header("content-length"), (end - first + 1).to_string());
        assert_eq!(part.header("etag"), tag);
    }
    let beyond = rig.fetch(&hash, &[("range", "bytes=99999-")]).await;
    assert_eq!((beyond.status, beyond.header("content-range")), (StatusCode::RANGE_NOT_SATISFIABLE, format!("bytes */{}", bytes.len()).as_str()));
    // 条件请求：没变就不再给；If-Range 对不上按整份给。
    let known = rig.fetch(&hash, &[("if-none-match", &tag)]).await;
    assert_eq!((known.status, known.body.len(), known.header("etag")), (StatusCode::NOT_MODIFIED, 0, tag.as_str()));
    let stale = rig.fetch(&hash, &[("range", "bytes=0-9"), ("if-range", "\"old\"")]).await;
    assert_eq!((stale.status, stale.body.len()), (StatusCode::OK, bytes.len()));

    // 没有扩展名的文件按文件头定类型，认不出的是 octet-stream。
    let plain = [3_u8, 1, 4, 1, 5];
    rig.upload("README", "", &plain).await;
    let fetched = rig.fetch(&sha256_hex(&plain), &[]).await;
    assert_eq!((fetched.header("content-type"), &fetched.body[..]), ("application/octet-stream", &plain[..]));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_bad_or_unknown_hash_reaches_no_file() {
    let rig = rig().await;
    rig.put("settings.json", &json!({ "secret": true }));
    rig.upload("p.png", "image/png", &bytes_of(PNG)).await;
    let hash = sha256_hex(&bytes_of(PNG));
    for bad in ["abc", &hash.to_uppercase(), &hash[1..], &format!("{hash}0"), "..%2F..%2Fsettings.json", "%2E%2E", &format!("{hash}.png%2F..%2F..%2Fsettings.json"), &format!("{hash}..png"), &format!("{hash}."), ".thumbs", ".upload-x.tmp"] {
        assert_eq!(rig.fetch(bad, &[]).await.code(), (400, "INVALID_REQUEST".into()), "{bad}");
    }
    assert_eq!(rig.fetch(&"0".repeat(64), &[]).await.code(), (404, "NOT_FOUND".into()));
    assert_eq!(rig.fetch(&format!("{}?thumb=64", "0".repeat(64)), &[]).await.code(), (404, "NOT_FOUND".into()));
}

#[tokio::test(flavor = "multi_thread")]
async fn thumbnails_are_bounded_cached_and_refuse_bombs() {
    let rig = rig().await;
    let bytes = picture(300, 200);
    let hash = sha256_hex(&bytes);
    rig.upload("wide.png", "image/png", &bytes).await;

    // 请求 100 像素，向上取到 128 一档；比例不变。
    let small = rig.fetch(&format!("{hash}?thumb=100"), &[]).await;
    assert_eq!((small.status, small.header("content-type")), (StatusCode::OK, "image/jpeg"));
    assert_eq!(small.header("etag"), format!("\"{hash}-t128\""));
    assert_eq!(small.header("content-length"), small.body.len().to_string());
    let decoded = image::load_from_memory(&small.body).unwrap().to_rgb8();
    assert_eq!(decoded.dimensions(), (128, 85));
    // 透明处垫白，不透明处仍是红。
    let (left, right) = (decoded.get_pixel(10, 40), decoded.get_pixel(118, 40));
    assert!(left.0.iter().all(|channel| *channel > 240), "{left:?}");
    assert!(right[0] > 200 && right[1] < 60 && right[2] < 60, "{right:?}");
    // 存在库旁的 .thumbs 里，第二次直接给同一份。
    let cached = rig.core.attachments.dir().join(".thumbs").join(format!("{hash}-128.jpg"));
    assert_eq!(std::fs::read(&cached).unwrap(), small.body);
    std::fs::write(&cached, b"cached").unwrap();
    assert_eq!(rig.fetch(&format!("{hash}.png?thumb=128"), &[]).await.body, b"cached");
    assert_eq!(rig.fetch(&format!("{hash}?thumb=128"), &[("if-none-match", &format!("\"{hash}-t128\""))]).await.status, StatusCode::NOT_MODIFIED);
    // 再大也只到 1024；小图不放大。
    assert_eq!(rig.fetch(&format!("{hash}?thumb=99999"), &[]).await.header("etag"), format!("\"{hash}-t1024\""));
    let same = image::load_from_memory(&rig.fetch(&format!("{hash}?thumb=512"), &[]).await.body).unwrap();
    assert_eq!((same.width(), same.height()), (300, 200));
    for bad in ["0", "-1", "abc", ""] {
        assert_eq!(rig.fetch(&format!("{hash}?thumb={bad}"), &[]).await.code(), (400, "INVALID_REQUEST".into()), "{bad}");
    }

    // 不是图片的没有缩略图。
    rig.upload("notes.txt", "text/plain", b"hello").await;
    assert_eq!(rig.fetch(&format!("{}?thumb=64", sha256_hex(b"hello")), &[]).await.code(), (415, "NOT_AN_IMAGE".into()));
    // 文件头对、内容坏的图片。
    let torn = &bytes[..60];
    rig.upload("torn.png", "image/png", torn).await;
    assert_eq!(rig.fetch(&format!("{}?thumb=64", sha256_hex(torn)), &[]).await.code(), (415, "NOT_AN_IMAGE".into()));

    // 解压炸弹：五十几个字节的 BMP 声称 30000×30000。按文件头里的尺寸拒绝，不去解码。
    let mut bomb = Vec::from(*b"BM");
    for field in [54_u32 + 30000 * 30000 * 3, 0, 54, 40, 30000, 30000] {
        bomb.extend(field.to_le_bytes());
    }
    bomb.extend([1, 0, 24, 0]);
    bomb.extend([0; 24]);
    assert_eq!(rig.upload("bomb.bmp", "image/bmp", &bomb).await.status, StatusCode::OK);
    let started = std::time::Instant::now();
    let refused = rig.fetch(&format!("{}?thumb=64", sha256_hex(&bomb)), &[]).await;
    assert_eq!(refused.code(), (422, "IMAGE_TOO_LARGE".into()));
    assert!(started.elapsed() < Duration::from_secs(2));
    let thumbs: Vec<_> = std::fs::read_dir(rig.core.attachments.dir().join(".thumbs")).unwrap().map(|entry| entry.unwrap().file_name().into_string().unwrap()).collect();
    assert!(thumbs.iter().all(|name| name.starts_with(&hash) && name.ends_with(".jpg")), "{thumbs:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_submitted_reference_must_be_in_the_store_and_desktop_shapes_pass() {
    let rig = rig().await;
    rig.write("t", "[]");
    let store = rig.core.attachments.dir().to_string_lossy().trim_start_matches(r"\\?\").to_owned();
    let hash = "ab".repeat(32);
    let location = format!("file://{}", std::path::Path::new(&store).join(format!("{hash}.png")).display());
    let with = |attachments: Value| json!({ "id": "u1", "role": "user", "content": { "text": "看图" }, "attachments": attachments });
    let absent = with(json!([{ "type": "image/png", "src": location, "name": "猫.png", "size": 3, "_fileManagerData": { "hash": hash, "internalPath": location } }]));

    let submit = |message: &Value| Request::post("/v1/chat/submit").header("content-type", "application/json").body(Body::from(json!({ "topic": topic("t"), "message": message }).to_string())).unwrap();
    let refused = rig.call(submit(&absent)).await;
    assert_eq!(refused.code(), (400, "INVALID_REQUEST".into()));
    let reason = refused.json()["error"]["message"].as_str().unwrap().to_owned();
    assert!(reason.contains("猫.png") && reason.contains(&hash) && reason.contains("/v1/chat/attachments"), "{reason}");
    assert_eq!((rig.history("t").len(), rig.records()), (0, 0), "被拒的提交什么都没留下");

    // 桌面端的其余写法不受影响：实时引用、没有哈希、路径在别处、内联数据。
    let check = |attachments: Value| rig.core.attachments.check(&with(attachments).to_string());
    for passing in [
        json!([{ "type": "text/markdown", "src": "file://D:\\笔记\\a.md", "name": "a.md", "isLiveReference": true, "_fileManagerData": { "hash": hash, "internalPath": location, "isLiveReference": true } }]),
        json!([{ "type": "image/png", "src": location, "name": "a.png", "_fileManagerData": {} }]),
        json!([{ "type": "image/png", "src": format!("file:///somewhere/else/{hash}.png"), "name": "a.png", "_fileManagerData": { "hash": hash } }]),
        json!([{ "type": "image/png", "src": "data:image/png;base64,AAAA", "name": "a.png", "_fileManagerData": { "hash": hash } }]),
        json!([{ "type": "image/png", "name": "a.png", "_fileManagerData": { "hash": hash } }]),
        json!([]),
        json!("不是数组"),
    ] {
        assert!(check(passing.clone()).is_ok(), "{passing}");
    }
    // 文件在库里就通过；路径的另一种写法（正斜杠、file:///）认的是同一个目录。
    std::fs::create_dir_all(rig.core.attachments.dir()).unwrap();
    let slashed = format!("file:///{}/{hash}.png", store.replace('\\', "/").trim_start_matches('/'));
    let other = with(json!([{ "type": "image/png", "src": slashed, "name": "猫.png", "_fileManagerData": { "hash": hash } }]));
    assert!(rig.core.attachments.check(&other.to_string()).is_err());
    std::fs::write(rig.core.attachments.dir().join(format!("{hash}.png")), b"png").unwrap();
    assert!(rig.core.attachments.check(&other.to_string()).is_ok());
    assert!(rig.core.attachments.check(&absent.to_string()).is_ok());
}

#[tokio::test(flavor = "multi_thread")]
async fn an_uploaded_image_reaches_the_model_through_a_message_that_only_references_it() {
    let rig = rig().await;
    let topic = TopicKey { owner_type: OwnerType::Agent, owner_id: "solo".into(), topic_id: "t".into() };
    rig.put("UserData/solo/topics/t/history.json", &json!([]));
    let feed = rig.feed();

    // 远端客户端：先传字节，拿到附件对象。
    let bytes = picture(40, 30);
    let attachment = rig.upload("猫.png", "image/png", &bytes).await.json()["attachment"].clone();
    let source = attachment["src"].as_str().unwrap().to_owned();
    // 再提交只带引用的消息：正文里没有任何图片数据。
    let message = json!({ "id": "u1", "role": "user", "content": { "text": "这是什么" }, "timestamp": 10, "attachments": [attachment] });
    let body = json!({ "topic": topic, "message": message }).to_string();
    assert!(body.len() < 2000 && !body.contains("base64"));
    let accepted = rig.call(Request::post("/v1/chat/submit").header("content-type", "application/json").body(Body::from(body)).unwrap()).await;
    assert_eq!((accepted.status, &accepted.json()["message_id"]), (StatusCode::OK, &json!("u1")));

    // 组装请求时，核心照旧向主进程要这张图的帧，凭的是附件对象里的路径。
    let mut asked = None;
    rig.wait("核心来要材料", || {
        asked = rig.frame(&mut Cursor::new(Scope::Host))["materials"].as_array().and_then(|asks| asks.first().cloned());
        asked.is_some()
    })
    .await;
    let ask = asked.unwrap();
    assert_eq!(ask["needs"], json!([{ "kind": "attachmentFrames", "source": source }]));
    assert_eq!(std::fs::read(source.trim_start_matches("file://")).unwrap(), bytes, "主进程按这个路径读得到上传的字节");
    rig.materials(&ask, json!({ "materials": [{ "frames": ["QUJD"] }] })).await.unwrap();

    rig.wait("请求到达后端", || !rig.backend.requests.lock().is_empty()).await;
    let request = rig.backend.requests.lock()[0].clone();
    let sent = request["messages"].as_array().unwrap().last().unwrap().clone();
    assert_eq!(sent["role"], "user");
    assert_eq!(sent["content"], json!([
        { "type": "text", "text": format!("这是什么\n\n[附加图片: {source}]") },
        { "type": "image_url", "image_url": { "url": "data:image/jpeg;base64,QUJD" } },
    ]));
    feed.send(Ok(text("一只猫"))).await.unwrap();
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(request["requestId"].as_str().unwrap(), Phase::Completed).await;
    // 历史里存的是引用，与桌面端发出的消息同形。
    let saved: Vec<Value> = serde_json::from_slice(&std::fs::read(rig.dir.path().join("UserData/solo/topics/t/history.json")).unwrap()).unwrap();
    assert_eq!(saved[0]["attachments"], message["attachments"]);
    assert_eq!(saved[1]["content"], "一只猫");
}
