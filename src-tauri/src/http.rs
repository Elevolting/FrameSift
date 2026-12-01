use reqwest::{
    header::{
        HeaderMap, HeaderName, HeaderValue, AUTHORIZATION, CONTENT_LENGTH, CONTENT_TYPE, COOKIE,
        LOCATION, RETRY_AFTER,
    },
    redirect::Policy,
    Client, Method, StatusCode, Url,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashMap},
    sync::Mutex,
    time::Duration,
};
use thiserror::Error;
use tokio::sync::oneshot;

#[derive(Debug, Error)]
enum HttpError {
    #[error("{0}")]
    Invalid(String),
    #[error("{method} {url} 失败：{source}")]
    Transport {
        method: Method,
        url: String,
        source: reqwest::Error,
    },
    #[error("请求 {url} 超时（{timeout_ms} ms）")]
    Timeout { url: String, timeout_ms: u64 },
    #[error("请求 {0} 已取消")]
    Cancelled(String),
}

pub(crate) struct HttpState {
    client: Client,
    requests: Mutex<HashMap<String, Option<oneshot::Sender<()>>>>,
}

impl HttpState {
    pub(crate) fn new() -> Result<Self, reqwest::Error> {
        Ok(Self {
            client: Client::builder().redirect(Policy::none()).build()?,
            requests: Mutex::new(HashMap::new()),
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Post {
    id: String,
    url: String,
    headers: BTreeMap<String, String>,
    body: String,
    timeout_ms: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Reply {
    status: u16,
    body: String,
    retry_after: Option<String>,
}

fn endpoint(url: Url) -> Result<Url, HttpError> {
    if !matches!(url.scheme(), "http" | "https")
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(HttpError::Invalid(
            "AI URL 必须是无内嵌凭据的 HTTP(S) 绝对地址".into(),
        ));
    }
    Ok(url)
}

fn diagnostic(url: &Url) -> String {
    let mut url = url.clone();
    url.set_query(None);
    url.set_fragment(None);
    url.into()
}

fn headers(input: BTreeMap<String, String>) -> Result<HeaderMap, HttpError> {
    input
        .into_iter()
        .map(|(name, value)| {
            let field = HeaderName::from_bytes(name.as_bytes()).map_err(|error| {
                HttpError::Invalid(format!("AI 请求头名称「{name}」无效：{error}"))
            })?;
            let value = HeaderValue::from_str(&value).map_err(|error| {
                HttpError::Invalid(format!("AI 请求头「{name}」的值无效：{error}"))
            })?;
            Ok((field, value))
        })
        .collect()
}

async fn request(
    client: &Client,
    url: Url,
    mut headers: HeaderMap,
    body: &str,
) -> Result<Reply, HttpError> {
    let mut url = url;
    let mut method = Method::POST;
    for hop in 0..=10 {
        let label = diagnostic(&url);
        let transport = |source: reqwest::Error| HttpError::Transport {
            method: method.clone(),
            url: label.clone(),
            source: source.without_url(),
        };
        let mut request = client
            .request(method.clone(), url.clone())
            .headers(headers.clone());
        if method == Method::POST {
            request = request.body(body.to_owned());
        }
        let response = request.send().await.map_err(transport)?;
        let status = response.status();
        if matches!(
            status,
            StatusCode::MOVED_PERMANENTLY
                | StatusCode::FOUND
                | StatusCode::SEE_OTHER
                | StatusCode::TEMPORARY_REDIRECT
                | StatusCode::PERMANENT_REDIRECT
        ) {
            if hop == 10 {
                return Err(HttpError::Invalid(format!(
                    "{method} {label} 超过 10 次重定向（{status}）"
                )));
            }
            let header = response.headers().get(LOCATION).cloned();
            let redirect_error = |reason: &str, body: &str| {
                HttpError::Invalid(format!(
                    "{method} {label} 重定向失败（{status}）：{reason}；响应：{body}"
                ))
            };
            let location = match header.as_ref().map(HeaderValue::to_str) {
                Some(Ok(location)) => location,
                _ => {
                    return Err(redirect_error(
                        "缺少有效 Location 头",
                        &response.text().await.map_err(transport)?,
                    ))
                }
            };
            let next = match url.join(location).ok().and_then(|url| endpoint(url).ok()) {
                Some(next) => next,
                None => {
                    return Err(redirect_error(
                        "Location 须解析为 HTTP(S) 地址",
                        &response.text().await.map_err(transport)?,
                    ))
                }
            };
            if next.origin() != url.origin() {
                for header in [
                    AUTHORIZATION,
                    COOKIE,
                    HeaderName::from_static("x-goog-api-key"),
                ] {
                    headers.remove(header);
                }
            }
            if status == StatusCode::SEE_OTHER {
                method = Method::GET;
                headers.remove(CONTENT_TYPE);
                headers.remove(CONTENT_LENGTH);
            }
            url = next;
            continue;
        }
        let retry_after = response
            .headers()
            .get(RETRY_AFTER)
            .map(|value| value.to_str().map(str::to_owned))
            .transpose()
            .map_err(|error| {
                HttpError::Invalid(format!(
                    "{method} {label} 返回无效的 Retry-After（{status}）：{error}"
                ))
            })?;
        return Ok(Reply {
            status: status.as_u16(),
            body: response.text().await.map_err(transport)?,
            retry_after,
        });
    }
    unreachable!("the redirect limit returns before this point")
}

async fn request_with_retry(
    client: &Client,
    url: Url,
    headers: HeaderMap,
    body: &str,
) -> Result<Reply, HttpError> {
    for attempt in 1..=3 {
        let result = request(client, url.clone(), headers.clone(), body).await;
        if let Err(HttpError::Transport {
            ref source,
            ref url,
            ref method,
        }) = result
        {
            // Connection failures happen before the request reaches the current endpoint.
            if attempt < 3 && source.is_connect() {
                let delay_ms = 300 * attempt;
                eprintln!(
                    "{}",
                    serde_json::json!({
                        "event": "framesift_ai_connection_retry", "url": url, "method": method.as_str(),
                        "attempt": attempt, "delay_ms": delay_ms, "error": source.to_string()
                    })
                );
                tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                continue;
            }
        }
        return result;
    }
    unreachable!("the last attempt returns its result")
}

#[tauri::command]
pub(crate) async fn ai_http_post(
    state: tauri::State<'_, HttpState>,
    post: Post,
) -> Result<Reply, String> {
    let Post {
        id,
        url,
        headers: input_headers,
        body,
        timeout_ms,
    } = post;
    if !(1..=300_000).contains(&timeout_ms) {
        return Err(format!("AI 请求超时须在 1–300000 ms，收到 {timeout_ms} ms"));
    }
    let url = endpoint(Url::parse(&url).map_err(|error| format!("AI URL 无法解析：{error}"))?)
        .map_err(|error| error.to_string())?;
    let label = diagnostic(&url);
    let headers = headers(input_headers).map_err(|error| error.to_string())?;
    let (send, receive) = oneshot::channel();
    {
        use std::collections::hash_map::Entry;
        let mut requests = state.requests.lock().map_err(|_| "AI 请求状态锁已损坏")?;
        match requests.entry(id.clone()) {
            Entry::Occupied(_) => return Err(format!("AI 请求标识「{id}」正在使用")),
            Entry::Vacant(entry) => {
                entry.insert(Some(send));
            }
        }
    }
    let result = tokio::select! {
        _ = receive => Err(HttpError::Cancelled(label.clone())),
        response = tokio::time::timeout(Duration::from_millis(timeout_ms), request_with_retry(&state.client, url, headers, &body)) => {
            response.unwrap_or(Err(HttpError::Timeout { url: label, timeout_ms }))
        }
    };
    state
        .requests
        .lock()
        .map_err(|_| "AI 请求状态锁已损坏")?
        .remove(&id);
    result.map_err(|error| error.to_string())
}

#[tauri::command]
pub(crate) fn cancel_ai_http_post(
    state: tauri::State<'_, HttpState>,
    id: String,
) -> Result<(), String> {
    // Leave the ID registered until the request future has stopped.
    let mut requests = state.requests.lock().map_err(|_| "AI 请求状态锁已损坏")?;
    if let Some(sender) = requests.get_mut(&id).and_then(Option::take) {
        if sender.send(()).is_err() {
            // The request completed before the cancellation reached it.
            return Ok(());
        }
    }
    Ok(())
}
