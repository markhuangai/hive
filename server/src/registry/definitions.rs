//! Preserve the complete definition for grant comparison. rmcp 3.13 drops
//! extension fields such as execution.taskSupport during Tool deserialization.
//! Only intercept tools/list, leaving protocol negotiation, session management,
//! correlation, transport errors and all other requests with the SDK.
use futures_util::stream::BoxStream;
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
use sse_core::{SseDecoder, SseEvent};
use std::{collections::HashMap, num::NonZeroUsize, sync::Arc};

#[derive(Clone)]
pub(super) struct Definitions(pub Client);
type Headers = HashMap<HeaderName, HeaderValue>;
type Error = StreamableHttpError<reqwest::Error>;
type Post = StreamableHttpPostResponse;
pub(super) const DIGEST: &str = "hive/definitionDigest";
const INVALID: Error =
    Error::UnexpectedServerResponse(std::borrow::Cow::Borrowed("invalid catalog response"));

fn preserve(mut frame: Value) -> Result<Post, Error> {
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
    Ok(Post::Json(serde_json::from_value(frame)?, None))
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
        let id = serde_json::to_value(&request.id)?;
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
        let mut data = Vec::new();
        let mut decoder =
            SseDecoder::with_limit(NonZeroUsize::new(limits.max_sse_event_size).ok_or(INVALID)?);
        let mut remaining = limits.max_json_response_size;
        while let Some(mut chunk) = response.chunk().await? {
            remaining = remaining.checked_sub(chunk.len()).ok_or(INVALID)?;
            if !stream {
                data.extend_from_slice(&chunk);
                continue;
            }
            while let Some(event) = decoder.next(&mut chunk) {
                if let SseEvent::Message(item) = event.map_err(|_| INVALID)? {
                    if item.data.trim().is_empty() {
                        continue;
                    }
                    let frame: Value = serde_json::from_str(&item.data)?;
                    if frame.get("id") == Some(&id) {
                        return preserve(frame);
                    }
                }
            }
        }
        if stream {
            return Err(INVALID);
        }
        preserve(serde_json::from_slice(&data)?)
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
    ) -> Result<BoxStream<'static, Result<sse_stream::Sse, SseError>>, Error> {
        self.0
            .get_stream_with_max_sse_event_size(
                uri,
                session,
                last,
                token,
                headers,
                super::client::LIMIT,
            )
            .await
    }
}
