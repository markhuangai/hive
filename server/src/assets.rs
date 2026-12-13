use axum::{
    extract::Path,
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};

#[derive(rust_embed::RustEmbed)]
#[folder = "../web/dist-live/"]
pub struct Assets;

pub async fn index() -> Response {
    let page = Assets::get("live.html").expect("entry validated at build time");
    (
        [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
        page.data,
    )
        .into_response()
}

pub async fn asset(Path(path): Path<String>) -> Response {
    match Assets::get(&format!("assets/{path}")) {
        Some(file) => (
            [(header::CONTENT_TYPE, file.metadata.mimetype())],
            file.data,
        )
            .into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}
