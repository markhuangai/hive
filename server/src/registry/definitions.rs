//! Preserve the complete definition for grant comparison. rmcp 3.13 drops
//! extension fields such as execution.taskSupport during Tool deserialization.
//! Only intercept tools/list, leaving protocol negotiation, session management,
//! correlation, transport errors and all other requests with the SDK.
use futures_util::{StreamExt, stream::BoxStream};
use reqwest::{
    Client,
    header::{HeaderName, HeaderValue},
};
use rmcp::{
    model::{ClientJsonRpcMessage, ClientRequest, JsonRpcMessage},
    transport::streamable_http_client::{
        SseError, StreamableHttpClient, StreamableHttpError, StreamableHttpPostResponse,
        StreamableHttpResponseLimits,
    },
};
use serde_json::Value;
use sse_stream::Sse;
use std::{collections::HashMap, sync::Arc};

#[derive(Clone)]
pub(super) struct Definitions(pub Client);
type Headers = HashMap<HeaderName, HeaderValue>;
type Error = StreamableHttpError<reqwest::Error>;
type Post = StreamableHttpPostResponse;
pub(super) const DIGEST: &str = "hive/definitionDigest";
const INVALID: Error =
    Error::UnexpectedServerResponse(std::borrow::Cow::Borrowed("invalid catalog response"));

fn invalid_event() -> SseError {
    SseError::Body(Box::new(std::io::Error::other("invalid catalog event")))
}

fn preserve(mut frame: Value) -> Result<Value, Error> {
    if let Some(tools) = frame
        .pointer_mut("/result/tools")
        .and_then(Value::as_array_mut)
    {
        for tool in tools {
            // serde_json uses sorted object keys. Arrays retain their original order.
            let digest = crate::db::sha256_hex(&serde_json::to_vec(tool)?);
            let object = tool.as_object_mut().ok_or(INVALID)?;
            let meta = object
                .entry("_meta")
                .or_insert_with(|| serde_json::json!({}));
            meta.as_object_mut()
                .ok_or(INVALID)?
                .insert(DIGEST.into(), Value::String(digest));
        }
    }
    Ok(frame)
}

// A response can start on POST and finish on GET with Last-Event-ID.
// Apply the same comparison data before rmcp decodes either stream.
fn preserve_event(event: Result<Sse, SseError>) -> Result<Sse, SseError> {
    let mut event = event?;
    if matches!(event.event.as_deref(), None | Some("") | Some("message"))
        && let Some(data) = &event.data
        && !data.trim().is_empty()
    {
        let frame: Value = serde_json::from_str(data).map_err(|_| invalid_event())?;
        if frame.pointer("/result/tools").is_some() {
            event.data = Some(preserve(frame).map_err(|_| invalid_event())?.to_string());
        }
    }
    Ok(event)
}

impl StreamableHttpClient for Definitions {
    type Error = reqwest::Error;
    async fn post_message(
        &self,
        uri: Arc<str>,
        message: ClientJsonRpcMessage,
        session: Option<Arc<str>>,
        token: Option<String>,
        headers: Headers,
    ) -> Result<Post, Error> {
        self.post_message_with_response_limits(
            uri,
            message,
            session,
            token,
            headers,
            Default::default(),
        )
        .await
    }
    async fn post_message_with_response_limits(
        &self,
        uri: Arc<str>,
        message: ClientJsonRpcMessage,
        session: Option<Arc<str>>,
        token: Option<String>,
        headers: Headers,
        limits: StreamableHttpResponseLimits,
    ) -> Result<Post, Error> {
        let JsonRpcMessage::Request(request) = &message else {
            return self
                .0
                .post_message_with_response_limits(uri, message, session, token, headers, limits)
                .await;
        };
        if !matches!(request.request, ClientRequest::ListToolsRequest(_)) {
            return self
                .0
                .post_message_with_response_limits(uri, message, session, token, headers, limits)
                .await;
        }
        let mut builder = self
            .0
            .post(uri.as_ref())
            .header("accept", "application/json, text/event-stream")
            .headers(headers.into_iter().collect());
        if let Some(session) = session {
            builder = builder.header("mcp-session-id", session.as_ref());
        }
        if let Some(token) = token {
            builder = builder.bearer_auth(token);
        }
        let mut response = builder.json(&message).send().await?.error_for_status()?;
        if !response.status().is_success() {
            return Err(INVALID);
        }
        let mime = response
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.split(';').next())
            .ok_or(INVALID)?
            .trim()
            .to_ascii_lowercase();
        let stream = match mime.as_str() {
            "application/json" => false,
            "text/event-stream" => true,
            _ => return Err(INVALID),
        };
        let mut remaining = limits.max_json_response_size;
        if stream {
            // Return a live stream so rmcp can answer requests (including
            // ping) before the server sends the catalog. Cap the whole body.
            remaining = remaining.min(limits.max_sse_event_size);
            let chunks = response.bytes_stream().map(move |chunk| {
                let chunk = chunk.map_err(std::io::Error::other)?;
                remaining = remaining
                    .checked_sub(chunk.len())
                    .ok_or_else(|| std::io::Error::other("catalog stream exceeds byte limit"))?;
                Ok::<_, std::io::Error>(chunk)
            });
            let events = sse_stream::SseStream::from_bytes_stream(chunks).map(preserve_event);
            return Ok(Post::Sse(events.boxed(), None));
        }
        let mut data = Vec::new();
        while let Some(chunk) = response.chunk().await? {
            remaining = remaining.checked_sub(chunk.len()).ok_or(INVALID)?;
            data.extend_from_slice(&chunk);
        }
        let frame = preserve(serde_json::from_slice(&data)?)?;
        Ok(Post::Json(serde_json::from_value(frame)?, None))
    }
    async fn delete_session(
        &self,
        uri: Arc<str>,
        session: Arc<str>,
        token: Option<String>,
        headers: Headers,
    ) -> Result<(), Error> {
        self.0.delete_session(uri, session, token, headers).await
    }
    async fn get_stream(
        &self,
        uri: Arc<str>,
        session: Option<Arc<str>>,
        last: Option<String>,
        token: Option<String>,
        headers: Headers,
    ) -> Result<BoxStream<'static, Result<Sse, SseError>>, Error> {
        let events = self
            .0
            .get_stream_with_max_sse_event_size(
                uri,
                session,
                last,
                token,
                headers,
                super::client::LIMIT,
            )
            .await?;
        Ok(events.map(preserve_event).boxed())
    }
}
