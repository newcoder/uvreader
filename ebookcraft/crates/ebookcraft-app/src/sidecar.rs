//! Local sidecar client and process handle.
//!
//! The sidecar is a token-protected, stateless EPUB build service. The app owns
//! project/task state; the sidecar only receives a Markdown path and an output
//! directory, then returns artifact paths.

use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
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
}

pub struct ExtractRequest<'a> {
    pub task_id: &'a str,
    pub source: &'a str,
    pub output_dir: &'a str,
    pub title: &'a str,
    pub author: &'a str,
    pub language: &'a str,
    pub pages: &'a str,
    pub password: &'a str,
    pub model: &'a str,
    pub extract_mode: &'a str,
    pub ai_config: Option<&'a Value>,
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
                "extractMode": request.extract_mode,
            },
        });
        if let Some(config) = request.ai_config {
            body["aiConfig"] = config.clone();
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
        let node = std::env::var("EBOOKCRAFT_NODE").unwrap_or_else(|_| "node".to_string());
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
        if let Ok(root) = std::env::var("QBR_UVREADER_ROOT") {
            command.env("QBR_UVREADER_ROOT", root);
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

fn sidecar_script() -> PathBuf {
    if let Some(script) = std::env::var_os("EBOOKCRAFT_SIDECAR_SCRIPT") {
        return PathBuf::from(script);
    }
    // Resolve relative to the executable so moving/copying the checkout does
    // not leave a stale compile-time path behind.
    if let Ok(executable) = std::env::current_exe()
        && let Some(directory) = executable.parent()
    {
        let candidate = directory
            .join("..")
            .join("..")
            .join("sidecar")
            .join("build-server.mjs");
        if candidate.is_file() {
            return candidate;
        }
    }
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("sidecar")
        .join("build-server.mjs")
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
