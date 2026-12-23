//! 网页目录链接可达性探测模块。
//!
//! 在 Rust 后端通过 `reqwest` 并发探测 `http/https` 链接，避免 WebView 的 CORS 限制。

use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::Emitter;
use tokio::sync::Semaphore;

/// 实时探测进度事件名称。
const PROBE_PROGRESS_EVENT: &str = "flowhub:web-probe-progress";

/// 默认并发探测数。
pub const DEFAULT_CONCURRENCY: usize = 8;
/// 允许的最小并发数。
pub const MIN_CONCURRENCY: usize = 1;
/// 允许的最大并发数。
pub const MAX_CONCURRENCY: usize = 32;
/// 单个链接的请求超时时间。
const REQUEST_TIMEOUT: Duration = Duration::from_secs(6);
/// 单个链接允许的最大重定向次数。
const MAX_REDIRECTS: usize = 5;
/// 探测请求使用的 User-Agent。
const PROBE_USER_AGENT: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) FlowHub/0.1";

/// 待探测的网页目标。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeTarget {
    /// 节点唯一标识。
    pub id: String,
    /// 待探测 URL。
    pub url: String,
}

/// 探测结果状态分级。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ProbeStatus {
    /// 链接可正常访问（HTTP 2xx / 3xx）。
    Ok,
    /// 链接明确失效（404 / 410 / DNS 失败 / 连接失败 / 格式无效）。
    Dead,
    /// 需人工确认（超时 / 401 / 403 / 429 / 5xx / 重定向异常）。
    Warning,
    /// 已跳过（非 http/https 协议或空链接）。
    Skipped,
}

/// 单个网页的探测结果。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeResult {
    /// 对应网页节点 ID。
    pub id: String,
    /// 原始 URL。
    pub url: String,
    /// 探测状态分级。
    pub status: ProbeStatus,
    /// HTTP 响应状态码（若有）。
    pub http_status: Option<u16>,
    /// 面向用户的简短原因描述。
    pub reason: String,
}

/// 实时探测进度载荷。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeProgress {
    /// 本次探测任务标识。
    pub run_id: Option<String>,
    /// 已完成数量。
    pub completed: usize,
    /// 总任务数量。
    pub total: usize,
    /// 当前累计可访问数。
    pub ok: usize,
    /// 当前累计失效数。
    pub dead: usize,
    /// 当前累计需确认数。
    pub warning: usize,
    /// 当前累计跳过数。
    pub skipped: usize,
    /// 刚刚完成探测的 URL。
    pub current_url: String,
}

/// URL 预处理结果。
#[derive(Debug, PartialEq, Eq)]
pub enum UrlCheck {
    /// 可探测的 HTTP/HTTPS 地址。
    Http(String),
    /// 格式非法，归类为失效。
    Invalid(String),
    /// 非 HTTP/HTTPS 协议或空地址，跳过探测。
    Skipped(String),
}

/// 规范化并限制探测并发数到安全范围 `[1, 32]`。
pub fn clamp_concurrency(value: Option<usize>) -> usize {
    value
        .unwrap_or(DEFAULT_CONCURRENCY)
        .clamp(MIN_CONCURRENCY, MAX_CONCURRENCY)
}

/// 检查 URL 是否适合发起网络探测。
pub fn check_probe_url(raw: &str) -> UrlCheck {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return UrlCheck::Skipped("空链接".to_string());
    }
    match url::Url::parse(trimmed) {
        Ok(parsed) => match parsed.scheme() {
            "http" | "https" => {
                if parsed.host_str().is_none() {
                    UrlCheck::Invalid("缺少域名".to_string())
                } else {
                    UrlCheck::Http(parsed.to_string())
                }
            }
            scheme => UrlCheck::Skipped(format!("跳过 {} 协议", scheme)),
        },
        Err(_) => UrlCheck::Invalid("网址格式无效".to_string()),
    }
}

/// 根据 HTTP 状态码划分探测结果级别与说明。
pub fn classify_http_status(code: u16) -> (ProbeStatus, String) {
    match code {
        200..=399 => (ProbeStatus::Ok, format!("HTTP {}", code)),
        // 401/403 通常说明站点在线，只是需要登录或反爬拦截，不列为失效噪音。
        401 => (ProbeStatus::Ok, "HTTP 401 在线（需登录）".to_string()),
        403 => (ProbeStatus::Ok, "HTTP 403 在线（访问受限）".to_string()),
        404 => (ProbeStatus::Dead, "HTTP 404 页面不存在".to_string()),
        410 => (ProbeStatus::Dead, "HTTP 410 资源已移除".to_string()),
        429 => (ProbeStatus::Warning, "HTTP 429 请求过于频繁".to_string()),
        400..=499 => (ProbeStatus::Warning, format!("HTTP {}", code)),
        500..=599 => (ProbeStatus::Warning, format!("HTTP {} 服务端错误", code)),
        _ => (ProbeStatus::Warning, format!("HTTP {}", code)),
    }
}

/// 判断 HEAD 响应状态码是否应回退为 GET 再次探测。
pub fn should_fallback_to_get(code: u16) -> bool {
    matches!(code, 400 | 403 | 405 | 501)
}

/// 根据 `reqwest` 错误分类探测状态与中文原因。
pub fn classify_reqwest_error(err: &reqwest::Error) -> (ProbeStatus, String) {
    if err.is_timeout() {
        return (ProbeStatus::Warning, "请求超时".to_string());
    }
    if err.is_redirect() {
        return (ProbeStatus::Warning, "重定向次数过多".to_string());
    }
    if err.is_connect() {
        let lower = err.to_string().to_lowercase();
        if lower.contains("dns")
            || lower.contains("resolve")
            || lower.contains("lookup")
            || lower.contains("no such host")
        {
            return (ProbeStatus::Dead, "域名解析失败".to_string());
        }
        return (ProbeStatus::Dead, "无法连接".to_string());
    }
    (ProbeStatus::Warning, "请求异常".to_string())
}

/// 构造复用的 HTTP 探测客户端（遵循系统代理）。
fn build_probe_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent(PROBE_USER_AGENT)
        .redirect(reqwest::redirect::Policy::limited(MAX_REDIRECTS))
        .timeout(REQUEST_TIMEOUT)
        .build()
        .map_err(|err| format!("创建网络探测客户端失败：{}", err))
}

/// 对单个合法 HTTP/HTTPS URL 执行 HEAD（必要时回退 GET）探测。
async fn probe_single(client: &reqwest::Client, target: ProbeTarget, normalized_url: String) -> ProbeResult {
    match client.head(&normalized_url).send().await {
        Ok(response) => {
            let code = response.status().as_u16();
            if should_fallback_to_get(code) {
                match client.get(&normalized_url).send().await {
                    Ok(get_response) => {
                        let get_code = get_response.status().as_u16();
                        let (status, reason) = classify_http_status(get_code);
                        return ProbeResult {
                            id: target.id,
                            url: target.url,
                            status,
                            http_status: Some(get_code),
                            reason,
                        };
                    }
                    Err(_) => {
                        let (status, reason) = classify_http_status(code);
                        return ProbeResult {
                            id: target.id,
                            url: target.url,
                            status,
                            http_status: Some(code),
                            reason,
                        };
                    }
                }
            }
            let (status, reason) = classify_http_status(code);
            ProbeResult {
                id: target.id,
                url: target.url,
                status,
                http_status: Some(code),
                reason,
            }
        }
        Err(head_err) => {
            // 部分服务器会直接断开 HEAD 连接，超时以外的错误尝试回退一次 GET。
            if !head_err.is_timeout() {
                if let Ok(get_response) = client.get(&normalized_url).send().await {
                    let get_code = get_response.status().as_u16();
                    let (status, reason) = classify_http_status(get_code);
                    return ProbeResult {
                        id: target.id,
                        url: target.url,
                        status,
                        http_status: Some(get_code),
                        reason,
                    };
                }
            }
            let (status, reason) = classify_reqwest_error(&head_err);
            ProbeResult {
                id: target.id,
                url: target.url,
                status,
                http_status: None,
                reason,
            }
        }
    }
}

/// 并发探测一组网页链接，过程中通过事件推送实时进度，最终按输入顺序返回结果。
#[tauri::command]
pub async fn probe_web_links(
    app: tauri::AppHandle,
    items: Vec<ProbeTarget>,
    concurrency: Option<usize>,
    run_id: Option<String>,
) -> Result<Vec<ProbeResult>, String> {
    if items.is_empty() {
        return Ok(Vec::new());
    }
    let client = build_probe_client()?;
    let total = items.len();
    let limit = clamp_concurrency(concurrency);
    let semaphore = Arc::new(Semaphore::new(limit));
    let completed = Arc::new(AtomicUsize::new(0));
    let ok_count = Arc::new(AtomicUsize::new(0));
    let dead_count = Arc::new(AtomicUsize::new(0));
    let warning_count = Arc::new(AtomicUsize::new(0));
    let skipped_count = Arc::new(AtomicUsize::new(0));
    let mut handles = Vec::with_capacity(total);

    for target in items {
        let app = app.clone();
        let client = client.clone();
        let semaphore = semaphore.clone();
        let run_id = run_id.clone();
        let completed = completed.clone();
        let ok_count = ok_count.clone();
        let dead_count = dead_count.clone();
        let warning_count = warning_count.clone();
        let skipped_count = skipped_count.clone();
        handles.push(tokio::spawn(async move {
            let result = match check_probe_url(&target.url) {
                UrlCheck::Skipped(reason) => ProbeResult {
                    id: target.id,
                    url: target.url,
                    status: ProbeStatus::Skipped,
                    http_status: None,
                    reason,
                },
                UrlCheck::Invalid(reason) => ProbeResult {
                    id: target.id,
                    url: target.url,
                    status: ProbeStatus::Dead,
                    http_status: None,
                    reason,
                },
                UrlCheck::Http(normalized_url) => {
                    let Ok(_permit) = semaphore.acquire().await else {
                        return ProbeResult {
                            id: target.id,
                            url: target.url,
                            status: ProbeStatus::Warning,
                            http_status: None,
                            reason: "并发调度中断".to_string(),
                        };
                    };
                    probe_single(&client, target, normalized_url).await
                }
            };
            match result.status {
                ProbeStatus::Ok => {
                    ok_count.fetch_add(1, Ordering::Relaxed);
                }
                ProbeStatus::Dead => {
                    dead_count.fetch_add(1, Ordering::Relaxed);
                }
                ProbeStatus::Warning => {
                    warning_count.fetch_add(1, Ordering::Relaxed);
                }
                ProbeStatus::Skipped => {
                    skipped_count.fetch_add(1, Ordering::Relaxed);
                }
            }
            let done = completed.fetch_add(1, Ordering::Relaxed) + 1;
            let _ = app.emit(
                PROBE_PROGRESS_EVENT,
                ProbeProgress {
                    run_id,
                    completed: done,
                    total,
                    ok: ok_count.load(Ordering::Relaxed),
                    dead: dead_count.load(Ordering::Relaxed),
                    warning: warning_count.load(Ordering::Relaxed),
                    skipped: skipped_count.load(Ordering::Relaxed),
                    current_url: result.url.clone(),
                },
            );
            result
        }));
    }

    let mut results = Vec::with_capacity(handles.len());
    for handle in handles {
        let result = handle
            .await
            .map_err(|err| format!("探测任务异常退出：{}", err))?;
        results.push(result);
    }
    Ok(results)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clamps_concurrency_to_valid_range() {
        assert_eq!(clamp_concurrency(None), DEFAULT_CONCURRENCY);
        assert_eq!(clamp_concurrency(Some(0)), MIN_CONCURRENCY);
        assert_eq!(clamp_concurrency(Some(12)), 12);
        assert_eq!(clamp_concurrency(Some(128)), MAX_CONCURRENCY);
    }

    #[test]
    fn checks_probeable_urls() {
        assert_eq!(check_probe_url(""), UrlCheck::Skipped("空链接".to_string()));
        assert_eq!(
            check_probe_url("file:///tmp/a.html"),
            UrlCheck::Skipped("跳过 file 协议".to_string())
        );
        assert_eq!(
            check_probe_url("not-a-url"),
            UrlCheck::Invalid("网址格式无效".to_string())
        );
        assert_eq!(
            check_probe_url("https://example.com/path"),
            UrlCheck::Http("https://example.com/path".to_string())
        );
    }

    #[test]
    fn classifies_http_status_codes() {
        assert_eq!(classify_http_status(200).0, ProbeStatus::Ok);
        assert_eq!(classify_http_status(302).0, ProbeStatus::Ok);
        assert_eq!(classify_http_status(404).0, ProbeStatus::Dead);
        assert_eq!(classify_http_status(410).0, ProbeStatus::Dead);
        assert_eq!(classify_http_status(401).0, ProbeStatus::Ok);
        assert_eq!(classify_http_status(403).0, ProbeStatus::Ok);
        assert_eq!(classify_http_status(429).0, ProbeStatus::Warning);
        assert_eq!(classify_http_status(502).0, ProbeStatus::Warning);
    }

    #[test]
    fn detects_head_fallback_codes() {
        assert!(should_fallback_to_get(405));
        assert!(should_fallback_to_get(403));
        assert!(should_fallback_to_get(501));
        assert!(should_fallback_to_get(400));
        assert!(!should_fallback_to_get(200));
        assert!(!should_fallback_to_get(404));
    }
}
