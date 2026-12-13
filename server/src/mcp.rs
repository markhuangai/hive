use crate::{
    api::Principal,
    diagnostics::{Event, Operation},
};
use axum::http::request::Parts;
use rmcp::{ErrorData, RoleServer, ServerHandler, model::*, service::RequestContext};

#[derive(Clone)]
pub struct Identity;

impl ServerHandler for Identity {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
    }

    async fn list_tools(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, ErrorData> {
        Ok(ListToolsResult {
            tools: vec![Tool::new(
                "identity",
                "Read the authenticated owner and company initialization state",
                serde_json::json!({"type":"object","properties":{},"additionalProperties":false})
                    .as_object()
                    .unwrap()
                    .clone(),
            )],
            ..Default::default()
        })
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, ErrorData> {
        if request.name != "identity" {
            return Err(ErrorData::invalid_params("Unknown tool", None));
        }
        let parts = context
            .extensions
            .get::<Parts>()
            .ok_or_else(|| ErrorData::internal_error("Request context missing", None))?;
        let principal = parts
            .extensions
            .get::<Principal>()
            .ok_or_else(|| ErrorData::invalid_request("Unauthenticated", None))?;
        if let Some(operation) = parts.extensions.get::<Operation>() {
            operation.emit(
                tracing::Level::INFO,
                Event {
                    name: "identity",
                    outcome: "completed",
                },
                "company-uninitialized",
                Some(&principal.0),
                200,
                false,
            )
        }
        Ok(
            CallToolResult::structured(serde_json::json!({"ownerId":principal.0,"company":null}))
                .into(),
        )
    }
}
