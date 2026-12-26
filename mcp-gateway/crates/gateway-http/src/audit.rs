//! 操作日志（审计日志）：在网关工具调用转发层统一记录每次 tools/call。
//!
//! - 一条调用一条 JSONL，按天滚动：`<配置目录>/logs/audit-YYYY-MM-DD.jsonl`
//! - 参数脱敏：键名含 token/password/secret/key/authorization/cookie 的值打码；
//!   长文本只记长度与截断摘要；shell 命令保留完整命令文本，输出只记长度与末尾摘要。
//! - 写入容错：异步写，失败静默丢弃，绝不阻断工具调用。
//! - 保留天数可配置（默认 30 天），写入时顺带清理过期文件。

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI64, Ordering};
use std::time::Instant;

use chrono::{DateTime, Local, NaiveDate, Utc};
use gateway_core::GatewayConfig;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

/// 单个字符串参数在日志里保留的最大字符数（命令字段除外，见 summarize_arguments）。
const MAX_ARG_CHARS: usize = 512;
/// 结果摘要保留的最大字符数。
const MAX_RESULT_CHARS: usize = 512;
/// 参数摘要序列化后的最大字符数，超出整体截断。
const MAX_ARGS_JSON_CHARS: usize = 4096;
/// 清理过期日志的最小间隔（秒），避免每次写入都扫目录。
const CLEANUP_INTERVAL_SECS: i64 = 3600;

static LAST_CLEANUP_TS: AtomicI64 = AtomicI64::new(0);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditEntry {
    pub ts: DateTime<Utc>,
    /// 来源地址（IP:端口），取不到时为 null。
    pub client: Option<String>,
    /// 客户端标识：mcp-session-id 或 user-agent，取不到时为 null。
    pub client_id: Option<String>,
    /// 服务名（端点路径里的 server_name）。
    pub server: String,
    /// 工具名（tools/call 的 params.name）。
    pub tool: String,
    /// 脱敏并截断后的参数摘要。
    pub arguments: Value,
    /// 批准结论：allowed（放行/批准）或 denied（策略/用户拒绝）。
    pub decision: String,
    /// 拒绝或错误原因摘要，成功时为 null。
    pub reason: Option<String>,
    /// 结果：success / error / denied。
    pub status: String,
    pub duration_ms: u64,
    /// 结果摘要：输出长度与末尾摘要，成功时也可能为 null。
    pub result_summary: Option<String>,
}

#[derive(Debug, Clone)]
pub struct AuditLogger {
    log_dir: PathBuf,
}

impl AuditLogger {
    /// 日志目录与配置文件同目录下的 logs/。
    pub fn from_config_path(config_path: &Path) -> Self {
        let base = config_path
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from("."));
        Self {
            log_dir: base.join("logs"),
        }
    }

    pub fn log_dir(&self) -> &Path {
        &self.log_dir
    }

    /// 异步记录一条日志；配置关闭时直接返回。写入失败静默丢弃，不阻断调用。
    pub fn record(&self, cfg: &GatewayConfig, entry: AuditEntry) {
        if !cfg.audit_log.enabled {
            return;
        }
        let retention_days = cfg.audit_log.retention_days;
        let log_dir = self.log_dir.clone();
        tokio::spawn(async move {
            let _ = tokio::task::spawn_blocking(move || {
                write_entry(&log_dir, &entry);
                maybe_cleanup(&log_dir, retention_days);
            })
            .await;
        });
    }

    /// 同步写入（测试与内部复用）。返回是否写成功，失败不 panic。
    pub fn write_sync(&self, entry: &AuditEntry) -> bool {
        write_entry(&self.log_dir, entry)
    }

    /// 查询最近日志：按时间倒序，支持工具名/状态/关键词筛选。
    pub fn query(
        &self,
        limit: usize,
        tool: Option<&str>,
        status: Option<&str>,
        keyword: Option<&str>,
    ) -> Vec<AuditEntry> {
        query_entries(&self.log_dir, limit, tool, status, keyword)
    }
}

fn write_entry(log_dir: &Path, entry: &AuditEntry) -> bool {
    if fs::create_dir_all(log_dir).is_err() {
        return false;
    }
    let day = entry.ts.with_timezone(&Local).format("%Y-%m-%d");
    let path = log_dir.join(format!("audit-{day}.jsonl"));
    let Ok(line) = serde_json::to_string(entry) else {
        return false;
    };
    let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) else {
        return false;
    };
    writeln!(file, "{line}").is_ok()
}

fn maybe_cleanup(log_dir: &Path, retention_days: u32) {
    let now = Utc::now().timestamp();
    let last = LAST_CLEANUP_TS.load(Ordering::Relaxed);
    if now - last < CLEANUP_INTERVAL_SECS {
        return;
    }
    if LAST_CLEANUP_TS
        .compare_exchange(last, now, Ordering::Relaxed, Ordering::Relaxed)
        .is_err()
    {
        return;
    }
    cleanup_old_logs(log_dir, retention_days);
}

/// 删除超过保留天数的 audit-*.jsonl。retention_days 为 0 表示不清理。
pub fn cleanup_old_logs(log_dir: &Path, retention_days: u32) {
    if retention_days == 0 {
        return;
    }
    let cutoff = Local::now().date_naive() - chrono::Duration::days(retention_days as i64);
    let Ok(entries) = fs::read_dir(log_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        let Some(date_str) = name
            .strip_prefix("audit-")
            .and_then(|rest| rest.strip_suffix(".jsonl"))
        else {
            continue;
        };
        if let Ok(date) = NaiveDate::parse_from_str(date_str, "%Y-%m-%d") {
            if date < cutoff {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
}

fn query_entries(
    log_dir: &Path,
    limit: usize,
    tool: Option<&str>,
    status: Option<&str>,
    keyword: Option<&str>,
) -> Vec<AuditEntry> {
    let limit = limit.clamp(1, 1000);
    let mut files: Vec<PathBuf> = Vec::new();
    if let Ok(entries) = fs::read_dir(log_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            if name
                .to_str()
                .is_some_and(|n| n.starts_with("audit-") && n.ends_with(".jsonl"))
            {
                files.push(entry.path());
            }
        }
    }
    // 文件名含日期，倒序即最近优先。
    files.sort();
    files.reverse();

    let keyword_lower = keyword.map(|k| k.to_lowercase());
    let mut out: Vec<AuditEntry> = Vec::new();
    for file in files {
        if out.len() >= limit {
            break;
        }
        let Ok(text) = fs::read_to_string(&file) else {
            continue;
        };
        for line in text.lines().rev() {
            if out.len() >= limit {
                break;
            }
            let Ok(entry) = serde_json::from_str::<AuditEntry>(line) else {
                continue;
            };
            if let Some(tool) = tool {
                if !entry.tool.to_lowercase().contains(&tool.to_lowercase()) {
                    continue;
                }
            }
            if let Some(status) = status {
                if entry.status != status {
                    continue;
                }
            }
            if let Some(keyword) = &keyword_lower {
                let haystack = format!(
                    "{} {} {} {} {}",
                    entry.server,
                    entry.tool,
                    entry.arguments,
                    entry.reason.clone().unwrap_or_default(),
                    entry.result_summary.clone().unwrap_or_default()
                )
                .to_lowercase();
                if !haystack.contains(keyword) {
                    continue;
                }
            }
            out.push(entry);
        }
    }
    out
}

/// 判断键名是否敏感，需要打码。
fn is_sensitive_key(key: &str) -> bool {
    let lower = key.to_lowercase();
    [
        "token",
        "password",
        "passwd",
        "secret",
        "api_key",
        "apikey",
        "authorization",
        "cookie",
        "credential",
        "private_key",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
        || lower == "key"
        || lower.ends_with("_key")
        || lower.ends_with("key") && lower.len() > 3 && lower.contains("api")
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    let kept: String = text.chars().take(max_chars).collect();
    format!("{kept}…[truncated, total {} chars]", text.chars().count())
}

/// 递归脱敏并截断参数。命令类字段（command/cmd/script）保留完整文本，
/// 这是审计核心；其余长文本只留截断摘要。
pub fn summarize_value(key: &str, value: &Value) -> Value {
    if is_sensitive_key(key) {
        return json!("***");
    }
    match value {
        Value::String(text) => {
            let lower_key = key.to_lowercase();
            if ["command", "cmd", "script", "shell"]
                .iter()
                .any(|needle| lower_key.contains(needle))
            {
                // 命令完整保留（仍设一个很宽的上限防异常超长）。
                Value::String(truncate_chars(text, 8192))
            } else if text.chars().count() > MAX_ARG_CHARS {
                json!({
                    "truncated": true,
                    "chars": text.chars().count(),
                    "preview": truncate_chars(text, 200),
                })
            } else {
                Value::String(text.clone())
            }
        }
        Value::Array(items) => {
            let summarized: Vec<Value> = items
                .iter()
                .take(50)
                .map(|item| summarize_value(key, item))
                .collect();
            if items.len() > 50 {
                json!({"truncated": true, "count": items.len(), "items": summarized})
            } else {
                Value::Array(summarized)
            }
        }
        Value::Object(map) => {
            let mut out = Map::new();
            for (child_key, child_value) in map {
                out.insert(child_key.clone(), summarize_value(child_key, child_value));
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

pub fn summarize_arguments(arguments: Option<&Value>) -> Value {
    let Some(arguments) = arguments else {
        return json!({});
    };
    let summarized = summarize_value("", arguments);
    let serialized = summarized.to_string();
    if serialized.chars().count() > MAX_ARGS_JSON_CHARS {
        return json!({
            "truncated": true,
            "chars": serialized.chars().count(),
            "preview": truncate_chars(&serialized, MAX_ARGS_JSON_CHARS),
        });
    }
    summarized
}

/// 从 JSON-RPC 响应判断结果：success / error / denied，并提取原因与结果摘要。
pub fn classify_result(response: &Value) -> (String, String, Option<String>, Option<String>) {
    // JSON-RPC 协议层错误
    if let Some(error) = response.get("error") {
        let message = error
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("unknown error")
            .to_string();
        let (status, decision) = if is_denied_text(&message) {
            ("denied", "denied")
        } else {
            ("error", "allowed")
        };
        return (
            status.to_string(),
            decision.to_string(),
            Some(truncate_chars(&message, MAX_RESULT_CHARS)),
            None,
        );
    }

    let result = response.get("result").cloned().unwrap_or(Value::Null);
    let is_error = result
        .get("isError")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let text = extract_result_text(&result);
    let summary = text.as_ref().map(|t| {
        let tail: String = {
            let chars: Vec<char> = t.chars().collect();
            let start = chars.len().saturating_sub(300);
            chars[start..].iter().collect()
        };
        format!("output {} chars, tail: {}", t.chars().count(), tail)
    });

    if is_error {
        let message = text.unwrap_or_else(|| "tool returned error".to_string());
        let (status, decision) = if is_denied_text(&message) {
            ("denied", "denied")
        } else {
            ("error", "allowed")
        };
        return (
            status.to_string(),
            decision.to_string(),
            Some(truncate_chars(&message, MAX_RESULT_CHARS)),
            summary,
        );
    }

    ("success".to_string(), "allowed".to_string(), None, summary)
}

fn is_denied_text(text: &str) -> bool {
    let lower = text.to_lowercase();
    text.contains("已拒绝")
        || text.contains("拒绝此命令")
        || text.contains("拒绝本次")
        || lower.contains("denied")
        || lower.contains("rejected by")
        || lower.contains("not approved")
        || lower.contains("permission denied by policy")
}

fn extract_result_text(result: &Value) -> Option<String> {
    if let Some(text) = result.as_str() {
        return Some(text.to_string());
    }
    if let Some(content) = result.get("content").and_then(Value::as_array) {
        let mut parts = Vec::new();
        for item in content {
            if let Some(text) = item.get("text").and_then(Value::as_str) {
                parts.push(text.to_string());
            }
        }
        if !parts.is_empty() {
            return Some(parts.join("\n"));
        }
    }
    if result.is_null() {
        return None;
    }
    Some(truncate_chars(&result.to_string(), 4096))
}

/// 一次工具调用的审计上下文：转发前构造，拿到响应后 finish 记录。
pub struct AuditCall {
    server: String,
    tool: String,
    arguments: Value,
    client: Option<String>,
    client_id: Option<String>,
    started: Instant,
}

impl AuditCall {
    /// 若请求不是 tools/call 返回 None（不记录 initialize/tools/list 等）。
    pub fn from_request(
        server: &str,
        request: &Value,
        client: Option<String>,
        client_id: Option<String>,
    ) -> Option<Self> {
        if request.get("method").and_then(Value::as_str) != Some("tools/call") {
            return None;
        }
        let params = request.get("params")?;
        let tool = params
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        Some(Self {
            server: server.to_string(),
            tool,
            arguments: summarize_arguments(params.get("arguments")),
            client,
            client_id,
            started: Instant::now(),
        })
    }

    pub fn finish(self, logger: &AuditLogger, cfg: &GatewayConfig, response: &Value) {
        let (status, decision, reason, result_summary) = classify_result(response);
        logger.record(
            cfg,
            AuditEntry {
                ts: Utc::now(),
                client: self.client,
                client_id: self.client_id,
                server: self.server,
                tool: self.tool,
                arguments: self.arguments,
                decision,
                reason,
                status,
                duration_ms: self.started.elapsed().as_millis() as u64,
                result_summary,
            },
        );
    }

    /// 转发层直接失败（服务不存在/禁用/进程错误）时记录。
    pub fn finish_error(self, logger: &AuditLogger, cfg: &GatewayConfig, error: &Value) {
        self.finish(logger, cfg, error);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_sensitive_keys_and_truncates_long_text() {
        let args = json!({
            "command": "curl -H 'Authorization: Bearer abc' https://example.com",
            "api_token": "super-secret-value",
            "nested": {"password": "hunter2", "path": "/tmp/a.txt"},
            "content": "x".repeat(5000),
        });
        let summarized = summarize_arguments(Some(&args));
        let text = summarized.to_string();
        assert!(
            !text.contains("super-secret-value"),
            "token must be redacted"
        );
        assert!(!text.contains("hunter2"), "password must be redacted");
        assert!(text.contains("curl"), "shell command kept in full");
        assert_eq!(summarized["api_token"], json!("***"));
        assert_eq!(summarized["nested"]["password"], json!("***"));
        assert_eq!(summarized["content"]["truncated"], json!(true));
        assert_eq!(summarized["content"]["chars"], json!(5000));
    }

    #[test]
    fn classifies_success_error_and_denied() {
        let ok =
            json!({"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"done"}]}});
        let (status, decision, reason, summary) = classify_result(&ok);
        assert_eq!(status, "success");
        assert_eq!(decision, "allowed");
        assert!(reason.is_none());
        assert!(summary.unwrap().contains("done"));

        let denied = json!({"jsonrpc":"2.0","id":1,"result":{"isError":true,"content":[{"type":"text","text":"MCP Gateway 已拒绝此命令：用户选择了拒绝本次"}]}});
        let (status, decision, reason, _) = classify_result(&denied);
        assert_eq!(status, "denied");
        assert_eq!(decision, "denied");
        assert!(reason.unwrap().contains("已拒绝"));

        let err =
            json!({"jsonrpc":"2.0","id":1,"error":{"code":-32603,"message":"server not found"}});
        let (status, decision, _, _) = classify_result(&err);
        assert_eq!(status, "error");
        assert_eq!(decision, "allowed");
    }

    #[test]
    fn writes_and_queries_jsonl() {
        let dir = tempfile::tempdir().unwrap();
        let logger = AuditLogger::from_config_path(&dir.path().join("config.v2.json"));
        let entry = AuditEntry {
            ts: Utc::now(),
            client: Some("127.0.0.1:1234".to_string()),
            client_id: None,
            server: "__builtin_skills__".to_string(),
            tool: "shell_command".to_string(),
            arguments: summarize_arguments(Some(&json!({"command":"echo hi","token":"abc"}))),
            decision: "allowed".to_string(),
            reason: None,
            status: "success".to_string(),
            duration_ms: 12,
            result_summary: Some("output 3 chars, tail: hi".to_string()),
        };
        assert!(logger.write_sync(&entry));
        let found = logger.query(10, Some("shell"), Some("success"), Some("echo"));
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].tool, "shell_command");
        assert!(!found[0].arguments.to_string().contains("abc"));
        assert!(logger.query(10, None, Some("denied"), None).is_empty());
    }

    #[test]
    fn cleanup_removes_old_files_only() {
        let dir = tempfile::tempdir().unwrap();
        let old = dir.path().join("audit-2020-01-01.jsonl");
        let today = Local::now().format("%Y-%m-%d");
        let recent = dir.path().join(format!("audit-{today}.jsonl"));
        fs::write(&old, "{}\n").unwrap();
        fs::write(&recent, "{}\n").unwrap();
        cleanup_old_logs(dir.path(), 30);
        assert!(!old.exists());
        assert!(recent.exists());
    }
}
