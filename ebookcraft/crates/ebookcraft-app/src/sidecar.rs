//! Local sidecar client and process handle.
//!
//! The sidecar is a token-protected, stateless EPUB build service. The app owns
//! project/task state; the sidecar only receives a Markdown path and an output
//! directory, then returns artifact paths.

use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::Duration;

use serde_json::{Value, json};

use ebookcraft_core::now_millis;

#[derive(Clone, Debug)]
pub struct SidecarClient {
    base: String,
    token: String,
}

pub struct BuildRequest<'a> {
    pub task_id: &'a str,
    pub markdown_path: &'a str,
    pub output_dir: &'a str,
    pub title: &'a str,
    pub author: &'a str,
    pub language: &'a str,
    pub ai_config: Option<&'a Value>,
    pub translation: Option<&'a Value>,
    pub book: Option<&'a Value>,
}

pub struct ExtractRequest<'a> {
    pub task_id: &'a str,
    pub source: &'a str,
    pub output_dir: &'a str,
    pub ocr_cache_dir: &'a str,
    pub title: &'a str,
    pub author: &'a str,
    pub language: &'a str,
    pub pages: &'a str,
    pub password: &'a str,
    pub model: &'a str,
    pub ocr_tier: &'a str,
    pub extract_mode: &'a str,
    pub use_ocr_cache: bool,
    pub ai_config: Option<&'a Value>,
    pub translation: Option<&'a Value>,
    pub book: Option<&'a Value>,
}

impl SidecarClient {
    pub fn new(base: impl Into<String>, token: impl Into<String>) -> Self {
        Self {
            base: base.into().trim_end_matches('/').to_string(),
            token: token.into(),
        }
    }

    pub fn health(&self) -> Result<Value, String> {
        self.request("GET", "/v2/health", None)
    }

    pub fn submit_build(&self, request: BuildRequest<'_>) -> Result<Value, String> {
        let mut body = json!({
            "taskId": request.task_id,
            "kind": "build",
            "outputDir": request.output_dir,
            "title": request.title,
            "author": request.author,
            "language": request.language,
            "input": { "markdownPath": request.markdown_path },
        });
        if let Some(config) = request.ai_config {
            body["aiConfig"] = config.clone();
        }
        if let Some(translation) = request.translation {
            body["translation"] = translation.clone();
        }
        if let Some(book) = request.book {
            body["book"] = book.clone();
        }
        self.request("POST", "/v2/tasks", Some(body))
    }

    pub fn review(
        &self,
        markdown: &str,
        rules: &Value,
        ai_config: &Value,
    ) -> Result<Value, String> {
        // Multi-chunk model calls can take minutes; this runs off the UI thread.
        self.request_with_timeout(
            "POST",
            "/v2/ai/review",
            Some(json!({
                "config": ai_config,
                "markdown": markdown,
                "rules": rules,
            })),
            Duration::from_secs(600),
        )
    }

    pub fn test_ai(&self, ai_config: &Value) -> Result<Value, String> {
        self.request_with_timeout(
            "POST",
            "/v2/ai/test",
            Some(json!({ "config": ai_config })),
            Duration::from_secs(60),
        )
    }

    pub fn build(&self, task_id: &str) -> Result<Value, String> {
        self.request("GET", &format!("/v2/tasks/{task_id}"), None)
    }

    pub fn cancel(&self, task_id: &str) -> Result<Value, String> {
        self.request("POST", &format!("/v2/tasks/{task_id}/cancel"), None)
    }

    /// Submit a one-off workshop tool task (OCR, convert, extract, questions,
    /// image/ebook packing, diagnostics). `input` is the tool runner payload.
    pub fn submit_tool(
        &self,
        task_id: &str,
        tool: &str,
        input: &Value,
        ai_config: Option<&Value>,
    ) -> Result<Value, String> {
        let mut body = json!({
            "taskId": task_id,
            "kind": "tool",
            "tool": tool,
            "input": input,
        });
        if let Some(config) = ai_config {
            body["aiConfig"] = config.clone();
        }
        self.request("POST", "/v2/tasks", Some(body))
    }

    pub fn submit_extract(&self, request: ExtractRequest<'_>) -> Result<Value, String> {
        let mut body = json!({
            "taskId": request.task_id,
            "kind": "extract",
            "outputDir": request.output_dir,
            "title": request.title,
            "author": request.author,
            "language": request.language,
            "input": {
                "source": request.source,
                "pages": request.pages,
                "password": request.password,
                "model": request.model,
                "ocrTier": request.ocr_tier,
                "extractMode": request.extract_mode,
                "ocrCacheDir": request.ocr_cache_dir,
                "useOcrCache": request.use_ocr_cache,
            },
        });
        if let Some(config) = request.ai_config {
            body["aiConfig"] = config.clone();
        }
        if let Some(translation) = request.translation {
            body["translation"] = translation.clone();
        }
        if let Some(book) = request.book {
            body["book"] = book.clone();
        }
        self.request("POST", "/v2/tasks", Some(body))
    }

    pub fn extract(&self, task_id: &str) -> Result<Value, String> {
        self.request("GET", &format!("/v2/tasks/{task_id}"), None)
    }

    pub fn cancel_extract(&self, task_id: &str) -> Result<Value, String> {
        self.request("POST", &format!("/v2/tasks/{task_id}/cancel"), None)
    }

    fn request(&self, method: &str, path: &str, body: Option<Value>) -> Result<Value, String> {
        self.request_with_timeout(method, path, body, Duration::from_secs(20))
    }

    fn request_with_timeout(
        &self,
        method: &str,
        path: &str,
        body: Option<Value>,
        timeout: Duration,
    ) -> Result<Value, String> {
        let (host, port) = http_base(&self.base)?;
        let mut stream = TcpStream::connect((host.as_str(), port))
            .map_err(|error| format!("连接 sidecar 失败：{error}"))?;
        let _ = stream.set_read_timeout(Some(timeout));
        let body_text = body.map(|value| value.to_string()).unwrap_or_default();
        let request = format!(
            "{method} {path} HTTP/1.1\r\nHost: {host}:{port}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body_text}",
            self.token,
            body_text.len()
        );
        stream
            .write_all(request.as_bytes())
            .map_err(|error| format!("发送 sidecar 请求失败：{error}"))?;
        let mut raw = Vec::new();
        stream
            .read_to_end(&mut raw)
            .map_err(|error| format!("读取 sidecar 响应失败：{error}"))?;
        let raw = String::from_utf8_lossy(&raw);
        let (head, payload) = raw
            .split_once("\r\n\r\n")
            .ok_or_else(|| "sidecar 响应格式错误".to_string())?;
        let status = head
            .lines()
            .next()
            .and_then(|line| line.split_whitespace().nth(1))
            .and_then(|value| value.parse::<u16>().ok())
            .unwrap_or(0);
        let value: Value = serde_json::from_str(payload.trim())
            .map_err(|error| format!("解析 sidecar 响应失败：{error}"))?;
        if status >= 400 {
            return Err(value["error"]
                .as_str()
                .unwrap_or("sidecar 请求失败")
                .to_string());
        }
        Ok(value)
    }
}

pub struct SidecarHandle {
    client: SidecarClient,
    child: Option<Child>,
    error: Option<String>,
}

impl SidecarHandle {
    /// A handle used when the app could not open/lock the workspace and must
    /// not start background helpers. Surfacing an error also blocks any task
    /// submission path that accidentally reaches the sidecar.
    pub fn disabled(reason: impl Into<String>) -> Self {
        Self {
            client: SidecarClient::new("http://127.0.0.1:1", ""),
            child: None,
            error: Some(reason.into()),
        }
    }

    pub fn start() -> Self {
        let configured_base = std::env::var("EBOOKCRAFT_SIDECAR_URL")
            .ok()
            .filter(|value| !value.trim().is_empty());
        let mut base = configured_base
            .clone()
            .unwrap_or_else(|| "http://127.0.0.1:8797".to_string());
        let token = std::env::var("EBOOKCRAFT_SIDECAR_TOKEN").unwrap_or_else(|_| generated_token());
        let mut client = SidecarClient::new(base.clone(), token.clone());

        if client.health().is_ok() {
            return Self {
                client,
                child: None,
                error: None,
            };
        }
        if std::env::var("EBOOKCRAFT_SIDECAR_AUTOSTART")
            .ok()
            .as_deref()
            == Some("0")
        {
            return Self {
                error: Some(format!("sidecar 未运行：{base}")),
                client,
                child: None,
            };
        }

        let script = sidecar_script();
        if !script.is_file() {
            return Self {
                error: Some(format!("找不到 sidecar 脚本：{}", script.display())),
                client,
                child: None,
            };
        }
        let node = sidecar_node();
        let mut port = http_base(&base).map(|(_, port)| port).unwrap_or(8797);
        if configured_base.is_none()
            && let Some(free) = free_port()
        {
            port = free;
            base = format!("http://127.0.0.1:{port}");
            client = SidecarClient::new(base.clone(), token.clone());
        }
        let mut command = Command::new(node);
        command
            .arg(&script)
            .env("EBOOKCRAFT_SIDECAR_PORT", port.to_string())
            .env("EBOOKCRAFT_SIDECAR_TOKEN", &token)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        match std::env::var("QBR_UVREADER_ROOT") {
            Ok(root) if !root.trim().is_empty() => {
                command.env("QBR_UVREADER_ROOT", root);
            }
            _ => {
                if let Some(root) = bundled_uvreader_root() {
                    command.env("QBR_UVREADER_ROOT", root);
                }
            }
        }
        for key in [
            "QBR_ENGINE_URL",
            "QBR_ENGINE_TOKEN",
            "QBR_ENGINE_PYTHON",
            "EBOOKCRAFT_PYTHON",
            "EBOOKCRAFT_MINERU_SOURCE",
        ] {
            if let Ok(value) = std::env::var(key) {
                command.env(key, value);
            }
        }
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(error) => {
                return Self {
                    error: Some(format!("启动 sidecar 失败：{error}")),
                    client,
                    child: None,
                };
            }
        };

        for _ in 0..40 {
            std::thread::sleep(Duration::from_millis(150));
            if client.health().is_ok() {
                return Self {
                    error: None,
                    client,
                    child: Some(child),
                };
            }
            if let Ok(Some(_)) = child.try_wait() {
                break;
            }
        }
        let _ = child.kill();
        Self {
            error: Some(format!("sidecar 启动超时：{base}")),
            client,
            child: None,
        }
    }

    pub fn client(&self) -> &SidecarClient {
        &self.client
    }

    pub fn error(&self) -> Option<&str> {
        self.error.as_deref()
    }
}

impl Drop for SidecarHandle {
    fn drop(&mut self) {
        if let Some(child) = &mut self.child {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

fn executable_dir() -> Option<PathBuf> {
    std::env::current_exe()
        .ok()
        .and_then(|executable| executable.parent().map(Path::to_path_buf))
}

fn sidecar_script() -> PathBuf {
    if let Some(script) = std::env::var_os("EBOOKCRAFT_SIDECAR_SCRIPT") {
        return PathBuf::from(script);
    }
    // Resolve relative to the executable so moving/copying the checkout does
    // not leave a stale compile-time path behind. The first two locations are
    // the installed Windows layout; the third is the cargo target/release
    // checkout layout.
    if let Some(directory) = executable_dir() {
        for candidate in [
            directory.join("sidecar").join("build-server.mjs"),
            directory
                .join("resources")
                .join("sidecar")
                .join("build-server.mjs"),
            directory
                .join("..")
                .join("..")
                .join("sidecar")
                .join("build-server.mjs"),
            directory
                .join("..")
                .join("sidecar")
                .join("build-server.mjs"),
        ] {
            if candidate.is_file() {
                return candidate;
            }
        }
    }
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("sidecar")
        .join("build-server.mjs")
}

fn sidecar_node() -> PathBuf {
    if let Some(node) = std::env::var_os("EBOOKCRAFT_NODE")
        && !node.is_empty()
    {
        return PathBuf::from(node);
    }
    if let Some(directory) = executable_dir() {
        for candidate in [
            directory.join("node.exe"),
            directory.join("runtime").join("node.exe"),
        ] {
            if candidate.is_file() {
                return candidate;
            }
        }
    }
    PathBuf::from("node")
}

fn bundled_uvreader_root() -> Option<PathBuf> {
    let directory = executable_dir()?;
    [
        directory.join("uvreader"),
        directory.join("resources").join("uvreader"),
    ]
    .into_iter()
    .find(|candidate| {
        candidate
            .join("apps")
            .join("desktop")
            .join("src")
            .join("main")
            .join("workshop-epub.js")
            .is_file()
    })
}

fn generated_token() -> String {
    format!("{:x}{:x}", now_millis(), std::process::id())
}

fn free_port() -> Option<u16> {
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).ok()?;
    listener.local_addr().ok().map(|address| address.port())
}

fn http_base(base: &str) -> Result<(String, u16), String> {
    let value = base
        .trim_start_matches("http://")
        .trim_start_matches("https://")
        .trim_end_matches('/');
    let (host, port) = value
        .rsplit_once(':')
        .ok_or_else(|| format!("sidecar 地址缺少端口：{base}"))?;
    let port = port
        .parse::<u16>()
        .map_err(|_| format!("sidecar 端口无效：{base}"))?;
    if host.is_empty() {
        return Err(format!("sidecar 主机为空：{base}"));
    }
    Ok((host.to_string(), port))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::net::{TcpListener, TcpStream};
    use std::process::Command;
    use std::sync::{Arc, Mutex};
    use std::thread::{self, JoinHandle};

    fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
        haystack
            .windows(needle.len())
            .position(|window| window == needle)
    }

    fn read_http_request(stream: &mut TcpStream) -> String {
        let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
        let mut raw = Vec::new();
        let mut buffer = [0u8; 4096];
        loop {
            let read = stream.read(&mut buffer).unwrap_or(0);
            if read == 0 {
                break;
            }
            raw.extend_from_slice(&buffer[..read]);
            let Some(end) = find_bytes(&raw, b"\r\n\r\n").map(|index| index + 4) else {
                continue;
            };
            let head = String::from_utf8_lossy(&raw[..end]);
            let length = head
                .lines()
                .find_map(|line| {
                    let (name, value) = line.split_once(':')?;
                    name.eq_ignore_ascii_case("content-length")
                        .then(|| value.trim().parse::<usize>().ok())
                        .flatten()
                })
                .unwrap_or(0);
            if raw.len() >= end + length {
                break;
            }
        }
        String::from_utf8_lossy(&raw).into_owned()
    }

    fn mock_server(
        responses: Vec<(u16, &'static str)>,
    ) -> (String, Arc<Mutex<Vec<String>>>, JoinHandle<()>) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let seen_clone = Arc::clone(&seen);
        let handle = thread::spawn(move || {
            for (status, body) in responses {
                let (mut stream, _) = listener.accept().unwrap();
                let request = read_http_request(&mut stream);
                seen_clone.lock().unwrap().push(request);
                let reason = if status < 400 { "OK" } else { "Error" };
                let response = format!(
                    "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                stream.write_all(response.as_bytes()).unwrap();
                let _ = stream.flush();
            }
        });
        (format!("http://127.0.0.1:{port}"), seen, handle)
    }

    fn split_request(raw: &str) -> (Vec<String>, serde_json::Value) {
        let (head, body) = raw.split_once("\r\n\r\n").expect("HTTP request body");
        let lines = head.lines().map(str::to_string).collect::<Vec<_>>();
        let value = if body.trim().is_empty() {
            serde_json::Value::Null
        } else {
            serde_json::from_str(body).expect("JSON request body")
        };
        (lines, value)
    }

    fn header<'a>(lines: &'a [String], name: &str) -> Option<&'a str> {
        lines.iter().skip(1).find_map(|line| {
            let (key, value) = line.split_once(':')?;
            key.trim().eq_ignore_ascii_case(name).then(|| value.trim())
        })
    }

    #[test]
    fn client_requests_cover_all_sidecar_methods_and_errors() {
        let (base, seen, handle) = mock_server(vec![
            (
                200,
                r#"{"ok":true,"capabilities":["build"],"tokenRequired":true}"#,
            ),
            (200, r#"{"id":"tsk_build_1","status":"queued"}"#),
            (200, r#"{"id":"tsk_build_1","status":"done"}"#),
            (202, r#"{"id":"tsk_build_1","status":"canceled"}"#),
            (401, r#"{"error":"unauthorized"}"#),
            (200, r#"{"id":"tsk_build_plain"}"#),
            (200, r#"{"id":"tsk_extract_1"}"#),
            (200, r#"{"id":"tsk_extract_1","status":"done"}"#),
            (202, r#"{"id":"tsk_extract_1","status":"canceled"}"#),
            (200, r#"{"ok":true,"issues":[],"warnings":[]}"#),
            (200, r#"{"ok":true,"latency":12}"#),
            (200, "not json"),
            (
                200,
                r#"{"id":"tsk_tool_1","kind":"tool","status":"queued"}"#,
            ),
        ]);
        let client = SidecarClient::new(format!("{base}/"), "secret-token");

        let health = client.health().unwrap();
        assert_eq!(health["ok"], true);

        let ai_config =
            serde_json::json!({"id": "custom", "base": "http://ai", "model": "mock", "key": "k"});
        let translation = serde_json::json!({
            "mode": "stacked",
            "target": "en",
            "classical": false,
            "script": "t",
            "glossary": "道=Dao",
            "lineAlign": true,
        });
        let book = serde_json::json!({
            "cover": { "mode": "template", "palette": "celadon", "fit": "cover", "subtitle": "副标题" },
            "styles": { "indent": 0, "spacing": 1, "headingAlign": "center" },
            "identifier": "urn:isbn:123",
            "tocTitle": "目录",
            "tocDepth": 2,
            "dropPrintedToc": false,
        });
        let build = client
            .submit_build(BuildRequest {
                task_id: "tsk_build_1",
                markdown_path: "C:\\书\\draft.md",
                output_dir: "C:\\out",
                title: "书名",
                author: "作者",
                language: "zh-Hans",
                ai_config: Some(&ai_config),
                translation: Some(&translation),
                book: Some(&book),
            })
            .unwrap();
        assert_eq!(build["id"], "tsk_build_1");
        assert_eq!(client.build("tsk_build_1").unwrap()["status"], "done");
        assert_eq!(client.cancel("tsk_build_1").unwrap()["status"], "canceled");
        let unauthorized = client
            .submit_build(BuildRequest {
                task_id: "tsk_bad_auth",
                markdown_path: "C:\\书\\draft.md",
                output_dir: "C:\\out",
                title: "",
                author: "",
                language: "zh-Hans",
                ai_config: None,
                translation: None,
                book: None,
            })
            .unwrap_err();
        assert_eq!(unauthorized, "unauthorized");
        let plain = client
            .submit_build(BuildRequest {
                task_id: "tsk_build_plain",
                markdown_path: "C:\\书\\plain.md",
                output_dir: "C:\\out",
                title: "Plain",
                author: "",
                language: "en",
                ai_config: None,
                translation: None,
                book: None,
            })
            .unwrap();
        assert_eq!(plain["id"], "tsk_build_plain");

        let extract = client
            .submit_extract(ExtractRequest {
                task_id: "tsk_extract_1",
                source: "C:\\书\\scan.pdf",
                output_dir: "C:\\out-extract",
                ocr_cache_dir: "C:\\out-extract-ocr",
                title: "扫描书",
                author: "作者",
                language: "zh-Hans",
                pages: "1-20",
                password: "pdf-secret",
                model: "pipeline",
                ocr_tier: "basic",
                extract_mode: "auto",
                use_ocr_cache: true,
                ai_config: Some(&ai_config),
                translation: Some(&translation),
                book: Some(&book),
            })
            .unwrap();
        assert_eq!(extract["id"], "tsk_extract_1");
        assert_eq!(client.extract("tsk_extract_1").unwrap()["status"], "done");
        assert_eq!(
            client.cancel_extract("tsk_extract_1").unwrap()["status"],
            "canceled"
        );

        let reviewed = client
            .review(
                "# 标题\n\n正文",
                &serde_json::json!([{"line": 1}]),
                &ai_config,
            )
            .unwrap();
        assert_eq!(reviewed["ok"], true);
        let tested = client.test_ai(&ai_config).unwrap();
        assert_eq!(tested["latency"], 12);
        assert!(client.build("tsk_malformed").unwrap_err().contains("解析"));
        let tool_input = serde_json::json!({
            "source": "C:\\books\\paper.pdf",
            "settings": { "calibrePath": "C:\\Calibre\\ebook-convert.exe" },
        });
        let tool = client
            .submit_tool(
                "tsk_tool_1",
                "docvortex-probe",
                &tool_input,
                Some(&ai_config),
            )
            .unwrap();
        assert_eq!(tool["id"], "tsk_tool_1");
        assert_eq!(tool["kind"], "tool");

        handle.join().unwrap();
        let requests = seen.lock().unwrap();
        assert_eq!(requests.len(), 13);

        let (first, first_body) = split_request(&requests[0]);
        assert!(first[0].starts_with("GET /v2/health "));
        assert_eq!(header(&first, "authorization"), Some("Bearer secret-token"));
        assert_eq!(
            header(&first, "content-type"),
            Some("application/json; charset=utf-8")
        );
        assert!(first_body.is_null());

        let (build_lines, build_body) = split_request(&requests[1]);
        assert!(build_lines[0].starts_with("POST /v2/tasks "));
        assert_eq!(build_body["taskId"], "tsk_build_1");
        assert_eq!(build_body["kind"], "build");
        assert_eq!(build_body["outputDir"], "C:\\out");
        assert_eq!(build_body["title"], "书名");
        assert_eq!(build_body["author"], "作者");
        assert_eq!(build_body["language"], "zh-Hans");
        assert_eq!(build_body["input"]["markdownPath"], "C:\\书\\draft.md");
        assert_eq!(build_body["aiConfig"]["model"], "mock");
        assert_eq!(build_body["translation"]["mode"], "stacked");
        assert_eq!(build_body["translation"]["lineAlign"], true);
        assert_eq!(build_body["book"]["cover"]["mode"], "template");
        assert_eq!(build_body["book"]["cover"]["palette"], "celadon");
        assert_eq!(build_body["book"]["styles"]["headingAlign"], "center");
        assert_eq!(build_body["book"]["tocDepth"], 2);
        assert_eq!(build_body["book"]["identifier"], "urn:isbn:123");

        let (build_status, _) = split_request(&requests[2]);
        assert!(build_status[0].starts_with("GET /v2/tasks/tsk_build_1 "));
        let (cancel, _) = split_request(&requests[3]);
        assert!(cancel[0].starts_with("POST /v2/tasks/tsk_build_1/cancel "));

        let (_, plain_body) = split_request(&requests[5]);
        assert!(plain_body.get("aiConfig").is_none());
        assert!(plain_body.get("translation").is_none());
        assert!(plain_body.get("book").is_none());
        let (_, extract_body) = split_request(&requests[6]);
        assert_eq!(extract_body["translation"]["mode"], "stacked");
        assert_eq!(extract_body["aiConfig"]["model"], "mock");
        assert_eq!(plain_body["author"], "");

        let (_, extract_body) = split_request(&requests[6]);
        assert_eq!(extract_body["kind"], "extract");
        assert_eq!(extract_body["input"]["source"], "C:\\书\\scan.pdf");
        assert_eq!(extract_body["input"]["pages"], "1-20");
        assert_eq!(extract_body["input"]["password"], "pdf-secret");
        assert_eq!(extract_body["input"]["model"], "pipeline");
        assert_eq!(extract_body["input"]["ocrTier"], "basic");
        assert_eq!(extract_body["input"]["extractMode"], "auto");
        assert_eq!(extract_body["input"]["ocrCacheDir"], "C:\\out-extract-ocr");
        assert_eq!(extract_body["input"]["useOcrCache"], true);
        assert_eq!(extract_body["aiConfig"]["key"], "k");
        assert_eq!(extract_body["book"]["cover"]["mode"], "template");
        assert_eq!(extract_body["book"]["tocTitle"], "目录");
        let (extract_get, _) = split_request(&requests[7]);
        assert!(extract_get[0].starts_with("GET /v2/tasks/tsk_extract_1 "));
        let (extract_cancel, _) = split_request(&requests[8]);
        assert!(extract_cancel[0].starts_with("POST /v2/tasks/tsk_extract_1/cancel "));

        let (_, review_body) = split_request(&requests[9]);
        assert_eq!(review_body["markdown"], "# 标题\n\n正文");
        assert_eq!(review_body["rules"][0]["line"], 1);
        assert_eq!(review_body["config"]["id"], "custom");
        let (_, test_body) = split_request(&requests[10]);
        assert_eq!(test_body["config"]["model"], "mock");
        let (tool_lines, tool_body) = split_request(&requests[12]);
        assert!(tool_lines[0].starts_with("POST /v2/tasks "));
        assert_eq!(tool_body["kind"], "tool");
        assert_eq!(tool_body["tool"], "docvortex-probe");
        assert_eq!(tool_body["input"]["source"], "C:\\books\\paper.pdf");
        assert_eq!(
            tool_body["input"]["settings"]["calibrePath"],
            "C:\\Calibre\\ebook-convert.exe"
        );
        assert_eq!(tool_body["aiConfig"]["key"], "k");
    }

    #[test]
    fn client_handles_error_statuses_malformed_payloads_and_bad_bases() {
        let (base, _seen, handle) = mock_server(vec![
            (500, r#"{"unexpected":"shape"}"#),
            (200, r#"not json"#),
            (404, r#"{"error":"missing task"}"#),
        ]);
        let client = SidecarClient::new(&base, "t");
        assert_eq!(client.health().unwrap_err(), "sidecar 请求失败");
        assert!(client.health().unwrap_err().contains("解析"));
        assert_eq!(client.build("missing").unwrap_err(), "missing task");
        handle.join().unwrap();

        let dead_port = free_port().unwrap();
        let dead = SidecarClient::new(format!("http://127.0.0.1:{dead_port}"), "t");
        assert!(dead.health().unwrap_err().contains("sidecar"));

        assert!(http_base("http://127.0.0.1").is_err());
        assert!(http_base("http://:8797").is_err());
        assert!(http_base("http://127.0.0.1:notaport").is_err());
        assert_eq!(
            http_base("https://127.0.0.1:8797/").unwrap(),
            ("127.0.0.1".to_string(), 8797)
        );
        assert!(!generated_token().is_empty());
        assert!(free_port().is_some());
    }

    #[test]
    fn disabled_handle_surfaces_its_reason() {
        let handle = SidecarHandle::disabled("工作区已被另一个实例打开");
        assert_eq!(handle.error(), Some("工作区已被另一个实例打开"));
        assert!(handle.client().health().is_err());
    }

    struct ChildGuard(Child);
    impl ChildGuard {
        fn try_wait(&mut self) -> std::io::Result<Option<std::process::ExitStatus>> {
            self.0.try_wait()
        }
    }
    impl Drop for ChildGuard {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    struct TempGuard(PathBuf);
    impl Drop for TempGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn client_runs_real_sidecar_build_and_native_extract_end_to_end() {
        use ebookcraft_core::{ProjectSource, SourceKind, Store, VersionKind};

        let node = std::env::var("EBOOKCRAFT_NODE").unwrap_or_else(|_| "node".to_string());
        let script = sidecar_script();
        let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("..");
        let workshop = repo_root
            .join("apps")
            .join("desktop")
            .join("src")
            .join("main")
            .join("workshop-epub.js");
        let jszip = repo_root
            .join("node_modules")
            .join("jszip")
            .join("lib")
            .join("index.js");
        if !script.is_file() || !workshop.is_file() || !jszip.is_file() {
            return;
        }
        if Command::new(&node).arg("--version").output().is_err() {
            return;
        }
        let temp = TempGuard(std::env::temp_dir().join(format!(
            "ebookcraft-sidecar-client-e2e-{}-{}",
            std::process::id(),
            now_millis()
        )));
        let output_dir = temp.0.join("output");
        let isolated = temp.0.join("local-app-data");
        fs::create_dir_all(&output_dir).unwrap();
        fs::create_dir_all(&isolated).unwrap();

        let store = Store::open(temp.0.join("workspace")).unwrap();
        let markdown = "# 第一章 潮汐\n\n正文段落。\n\n## 小节\n\n更多正文。\n";
        let (project, version) = store
            .import_markdown_project("端到端书稿", temp.0.join("input/book.md"), markdown)
            .unwrap();
        let markdown_path = store.project_draft_path(project.id());

        let port = free_port().expect("free port");
        let token = "rust-sidecar-e2e-token";
        let mut command = Command::new(&node);
        command
            .arg(&script)
            .env("EBOOKCRAFT_SIDECAR_PORT", port.to_string())
            .env("EBOOKCRAFT_SIDECAR_TOKEN", token)
            .env("QBR_UVREADER_ROOT", &repo_root)
            .env("QBR_ENGINE_URL", "http://127.0.0.1:1")
            .env("QBR_ENGINE_TOKEN", "")
            .env("QBR_ENGINE_PYTHON", "")
            .env("EBOOKCRAFT_PYTHON", "")
            .env("LOCALAPPDATA", &isolated)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let Ok(child) = command.spawn() else {
            return;
        };
        let mut child = ChildGuard(child);
        let base = format!("http://127.0.0.1:{port}");
        let client = SidecarClient::new(&base, token);
        let mut ready = false;
        let mut last_error = String::new();
        for _ in 0..100 {
            match client.health() {
                Ok(_) => {
                    ready = true;
                    break;
                }
                Err(error) => last_error = error,
            }
            if let Ok(Some(status)) = child.try_wait() {
                panic!("sidecar exited early: {status}");
            }
            thread::sleep(Duration::from_millis(100));
        }
        assert!(ready, "sidecar did not become ready: {last_error}");

        let created = client
            .submit_build(BuildRequest {
                task_id: "tsk_rust_build",
                markdown_path: markdown_path.to_str().unwrap(),
                output_dir: output_dir.to_str().unwrap(),
                title: project.name.as_str(),
                author: "作者",
                language: "zh-Hans",
                ai_config: None,
                translation: None,
                book: Some(&serde_json::json!({
                    "cover": { "mode": "template", "palette": "paper" },
                    "styles": { "indent": 1, "spacing": 0.5, "headingAlign": "center" },
                    "identifier": "urn:ebookcraft:rust-e2e",
                    "tocTitle": "端到端目录",
                    "tocDepth": 2,
                    "dropPrintedToc": false,
                })),
            })
            .unwrap();
        assert_eq!(created["id"], "tsk_rust_build");
        let mut build = created;
        for _ in 0..200 {
            if matches!(
                build["status"].as_str(),
                Some("done" | "failed" | "canceled")
            ) {
                break;
            }
            thread::sleep(Duration::from_millis(50));
            build = client.build("tsk_rust_build").unwrap();
        }
        assert_eq!(build["status"], "done", "{build}");
        let epub = PathBuf::from(build["result"]["epub"].as_str().unwrap());
        assert!(epub.is_file());
        assert_eq!(&fs::read(&epub).unwrap()[..2], b"PK");
        let copied = store.copy_version_book(&version, &epub).unwrap();
        assert!(copied > 0);
        let stored_epub = store.version_book_path(project.id(), version.id());
        let stored_bytes = fs::read(&stored_epub).unwrap();
        assert_eq!(&stored_bytes[..2], b"PK");
        assert!(
            stored_bytes
                .windows(b"cover.svg".len())
                .any(|window| window == b"cover.svg"),
            "book settings reached the packaged EPUB cover"
        );

        let pdf_source = repo_root
            .join("apps")
            .join("desktop")
            .join("test-fixtures")
            .join("cjk.pdf");
        if pdf_source.is_file() {
            let mut pdf_project = store
                .create_project(
                    "PDF 端到端",
                    ProjectSource::new(SourceKind::Pdf, &pdf_source).with_pages("1-2"),
                )
                .unwrap();
            let output_extract = temp.0.join("output-extract");
            fs::create_dir_all(&output_extract).unwrap();
            let extract_created = client
                .submit_extract(ExtractRequest {
                    task_id: "tsk_rust_extract",
                    source: pdf_source.to_str().unwrap(),
                    output_dir: output_extract.to_str().unwrap(),
                    ocr_cache_dir: "",
                    title: pdf_project.name.as_str(),
                    author: "作者",
                    language: "zh-Hans",
                    pages: "1-2",
                    password: "",
                    model: "vlm",
                    ocr_tier: "",
                    extract_mode: "auto",
                    use_ocr_cache: true,
                    ai_config: None,
                    translation: None,
                    book: None,
                })
                .unwrap();
            assert_eq!(extract_created["id"], "tsk_rust_extract");
            let mut extract = extract_created;
            for _ in 0..400 {
                if matches!(
                    extract["status"].as_str(),
                    Some("done" | "failed" | "canceled")
                ) {
                    break;
                }
                thread::sleep(Duration::from_millis(50));
                extract = client.extract("tsk_rust_extract").unwrap();
            }
            assert_eq!(extract["status"], "done", "{extract}");
            assert_eq!(extract["result"]["extractor"], "native");
            assert!(extract["result"]["sourceMapPath"].is_string());
            let extracted_markdown =
                PathBuf::from(extract["result"]["markdownPath"].as_str().unwrap());
            let source_map = PathBuf::from(extract["result"]["sourceMapPath"].as_str().unwrap());
            let extracted_epub = PathBuf::from(extract["result"]["epub"].as_str().unwrap());
            assert!(extracted_markdown.is_file());
            assert!(source_map.is_file());
            assert!(extracted_epub.is_file());
            let text = fs::read_to_string(&extracted_markdown).unwrap();
            assert!(text.contains("<!--page:"));
            let extract_version = store
                .adopt_draft(&mut pdf_project, &text, VersionKind::Extract, "PDF 提取")
                .unwrap();
            store
                .copy_version_book(&extract_version, &extracted_epub)
                .unwrap();
            assert!(
                store
                    .version_book_path(pdf_project.id(), extract_version.id())
                    .is_file()
            );
        }

        // Non-PDF source extraction: images/EPUB/DOCX share the same result
        // contract (markdownPath + epub, no source-map) and book settings.
        let svg_source = temp.0.join("picture.svg");
        fs::write(
            &svg_source,
            r##"<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="#a8895f"/></svg>"##,
        )
        .unwrap();
        let mut image_project = store
            .create_project(
                "图片端到端",
                ProjectSource::new(SourceKind::Image, &svg_source),
            )
            .unwrap();
        let output_image = temp.0.join("output-image");
        fs::create_dir_all(&output_image).unwrap();
        let image_created = client
            .submit_extract(ExtractRequest {
                task_id: "tsk_rust_image",
                source: svg_source.to_str().unwrap(),
                output_dir: output_image.to_str().unwrap(),
                ocr_cache_dir: "",
                title: image_project.name.as_str(),
                author: "作者",
                language: "zh-Hans",
                pages: "",
                password: "",
                model: "vlm",
                ocr_tier: "",
                extract_mode: "auto",
                use_ocr_cache: true,
                ai_config: None,
                translation: None,
                book: Some(&serde_json::json!({
                    "cover": { "mode": "template", "palette": "paper" }
                })),
            })
            .unwrap();
        assert_eq!(image_created["id"], "tsk_rust_image");
        let mut image_extract = image_created;
        for _ in 0..200 {
            if matches!(
                image_extract["status"].as_str(),
                Some("done" | "failed" | "canceled")
            ) {
                break;
            }
            thread::sleep(Duration::from_millis(50));
            image_extract = client.extract("tsk_rust_image").unwrap();
        }
        assert_eq!(image_extract["status"], "done", "{image_extract}");
        assert_eq!(image_extract["result"]["extractor"], "image");
        assert!(image_extract["result"]["sourceMapPath"].is_null());
        let image_markdown_path =
            PathBuf::from(image_extract["result"]["markdownPath"].as_str().unwrap());
        let image_markdown = fs::read_to_string(&image_markdown_path).unwrap();
        assert!(image_markdown.contains("# 图片端到端"));
        assert!(image_markdown.contains("images/image-001.svg"));
        let image_epub = PathBuf::from(image_extract["result"]["epub"].as_str().unwrap());
        let image_epub_bytes = fs::read(&image_epub).unwrap();
        assert!(
            image_epub_bytes
                .windows(b"cover.svg".len())
                .any(|window| window == b"cover.svg"),
            "extract-triggered build applied the template cover"
        );
        let image_version = store
            .adopt_draft(
                &mut image_project,
                &image_markdown,
                VersionKind::Extract,
                "图片 提取",
            )
            .unwrap();
        store
            .copy_version_book(&image_version, &image_epub)
            .unwrap();
        assert!(
            store
                .version_book_path(image_project.id(), image_version.id())
                .is_file()
        );
        drop(child);
    }
}
