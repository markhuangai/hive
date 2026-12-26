use crate::portable::{Host, Upstream};
use std::time::Duration;

const LIMIT: usize = 8192;

#[derive(Default)]
pub(crate) struct Capture {
    bytes: Vec<u8>,
    pub incomplete: bool,
}

impl Capture {
    pub fn push(&mut self, chunk: &[u8]) {
        let count = chunk.len().min(LIMIT - self.bytes.len());
        self.bytes.extend_from_slice(&chunk[..count]);
        self.incomplete |= count < chunk.len();
    }

    pub async fn read(&mut self, mut response: reqwest::Response) {
        let read = async {
            while let Some(chunk) = response.chunk().await? {
                self.push(&chunk);
                if self.incomplete {
                    break;
                }
            }
            Ok::<_, reqwest::Error>(())
        };
        if !matches!(
            tokio::time::timeout(Duration::from_secs(2), read).await,
            Ok(Ok(()))
        ) {
            self.incomplete = true;
        }
    }

    pub fn body(&self, host: &Host, upstream: &Upstream) -> Option<String> {
        host.mask_response(
            &String::from_utf8_lossy(&self.bytes),
            upstream,
            self.incomplete,
        )
    }

    pub fn reason(&self, status: u16) -> &'static str {
        match status {
            200..=299 => "unexpected-provider-response",
            401 | 403 => "provider-authentication",
            429 => "provider-rate-limit",
            300..=399 => "provider-redirect",
            500..=599 => "provider-unavailable",
            400 | 422 => {
                let parsed =
                    serde_json::from_slice::<serde_json::Value>(&self.bytes).unwrap_or_default();
                let error = &parsed["error"];
                match error["message"].as_str() {
                    Some(m)
                        if m.contains("Function tools with reasoning_effort are not supported") =>
                    {
                        "tools-with-reasoning"
                    }
                    _ => match error["param"].as_str() {
                        Some("model") => "invalid-model",
                        Some("tools") => "invalid-tools",
                        Some(
                            "reasoning_effort"
                            | "reasoning.effort"
                            | "output_config.effort"
                            | "thinking",
                        ) => "invalid-thinking",
                        _ => "provider-rejected",
                    },
                }
            }
            _ => "provider-rejected",
        }
    }
}

pub(crate) fn mask<'a>(
    text: &str,
    keys: impl IntoIterator<Item = &'a str>,
    incomplete: bool,
) -> String {
    // Canonicalize alternate JSON escapes before matching keys, or withhold ambiguous fragments.
    let canonical;
    let text = if text.contains(r"\u") || text.contains(r"\/") {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(text) else {
            return "[REDACTED]".to_owned();
        };
        canonical = value.to_string();
        if canonical.contains(r"\\u") || canonical.contains(r"\\/") {
            return "[REDACTED]".to_owned();
        }
        &canonical
    } else {
        text
    };
    // Mark source offsets once so overlapping keys never rewrite the replacement text.
    let mut hidden = vec![false; text.len()];
    for key in keys.into_iter().filter(|s| !s.is_empty()) {
        let encoded = serde_json::to_string(key).expect("string");
        for value in [key, &encoded[1..encoded.len() - 1]] {
            for (start, _) in text.match_indices(value) {
                hidden[start..start + value.len()].fill(true);
            }
            if incomplete
                && let Some((n, _)) = value
                    .char_indices()
                    .rev()
                    .find(|(n, _)| *n > 0 && text.ends_with(&value[..*n]))
            {
                hidden[text.len() - n..].fill(true);
            }
        }
    }
    let mut output = String::new();
    for (i, c) in text.char_indices() {
        if !hidden[i] {
            output.push(c);
        } else if i == 0 || !hidden[i - 1] {
            output.push_str("[REDACTED]");
        }
    }
    output
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redaction_does_not_reprocess_markers_or_leave_partial_keys() {
        assert!(mask(r#"{"message":"ab\u0063\/def"}"#, ["abc/def"], false).contains("[REDACTED]"));
        let nested = serde_json::json!({"message": r#"{"example":"ab\u0063\/def"}"#}).to_string();
        assert_eq!(mask(&nested, ["abc/def"], false), "[REDACTED]");
        assert_eq!(mask("EEEE", ["E"; 32], false), "[REDACTED]");
        assert_eq!(mask("start-abc", ["abcd"], true), "start-[REDACTED]");
        assert_eq!(mask("a\\\"b", ["a\"b"], false), "[REDACTED]");
    }
}
