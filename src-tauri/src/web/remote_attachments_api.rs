//! `POST /remote/attachments/stage` — stage a phone upload for a terminal.
//!
//! Two paths share the route:
//! - Raster screenshots (`Content-Type: image/png` / `image/jpeg`) keep the
//!   strict magic-byte, size and dimension validation of
//!   [`AttachmentStager::stage`].
//! - Any other valid MIME type (PDF, text, zip, SVG, Office, source files …)
//!   is staged as a generic file through [`AttachmentStager::stage_file`],
//!   with an optional percent-encoded `X-Attachment-Filename` header.
//!
//! The response is the standard [`IpcBody`] envelope carrying the absolute path,
//! byte size and dimensions; the client types that path into the terminal over
//! the existing terminal WS `write` frame.
//!
//! Chat (ACP) sessions do not use this route: they accept inline image blocks.

use axum::{
    body::Bytes,
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::Serialize;

use super::fs_api::IpcBody;
use crate::remote_attachments::{
    AttachmentError, AttachmentStager, ImageKind, StagedAttachment, MAX_FILE_ATTACHMENT_BYTES,
};

/// Optional client-supplied file name for generic uploads (percent-encoding
/// allowed, e.g. `%E6%8A%A5%E5%91%8A.pdf`).
const FILENAME_HEADER: &str = "x-attachment-filename";

/// Success payload (`data` field of the [`IpcBody`] envelope).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StagedAttachmentDto {
    /// Absolute path to type into the terminal.
    pub path: String,
    pub bytes: u64,
    /// Raster dimensions; `0` for generic files.
    pub width: u32,
    pub height: u32,
    pub mime: String,
    /// Sanitized client file name for generic uploads. Omitted for screenshots
    /// so the legacy payload shape is unchanged.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_name: Option<String>,
}

/// `POST /remote/attachments/stage` with a raw body.
///
/// The route is registered with `DefaultBodyLimit::max(BODY_LIMIT)`; the
/// service re-checks each cap so direct callers cannot bypass it.
pub async fn stage(headers: HeaderMap, body: Bytes) -> Response {
    let content_type = match declared_content_type(&headers) {
        Ok(value) => value,
        Err(response) => return response,
    };
    let file_name = headers
        .get(FILENAME_HEADER)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);

    let bytes = body.to_vec();
    let result = match ImageKind::from_content_type(&content_type) {
        Some(kind) => {
            tokio::task::spawn_blocking(move || {
                AttachmentStager::default().stage(&bytes, Some(kind))
            })
            .await
        }
        None => {
            tokio::task::spawn_blocking(move || {
                AttachmentStager::default().stage_file(&bytes, &content_type, file_name.as_deref())
            })
            .await
        }
    };

    match result {
        Ok(Ok(staged)) => staged_response(staged),
        Ok(Err(error)) => error_response(error),
        Err(error) => {
            log::warn!(
                target: "se_manager::remote_attachments",
                "operation=stage_attachment stable_code=STAGE_FAILED error={error}"
            );
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(IpcBody::<()>::err(
                    "attachment staging task failed",
                    "STAGE_FAILED",
                )),
            )
                .into_response()
        }
    }
}

fn staged_response(staged: StagedAttachment) -> Response {
    log::info!(
        target: "se_manager::remote_attachments",
        "operation=stage_attachment stable_code=OK bytes={} width={} height={} mime={}",
        staged.bytes,
        staged.width,
        staged.height,
        staged.mime
    );
    let dto = StagedAttachmentDto {
        path: staged.path.to_string_lossy().into_owned(),
        bytes: staged.bytes,
        width: staged.width,
        height: staged.height,
        mime: staged.mime,
        file_name: staged.file_name,
    };
    (StatusCode::OK, Json(IpcBody::ok(dto))).into_response()
}

/// Extract the `Content-Type` essence (`type/subtype`, parameters dropped).
/// A missing, empty or non-text header is rejected before any body work.
fn declared_content_type(headers: &HeaderMap) -> Result<String, Response> {
    let Some(value) = headers.get(header::CONTENT_TYPE) else {
        return Err(unsupported_media_type("missing Content-Type"));
    };
    let Ok(value) = value.to_str() else {
        return Err(unsupported_media_type("invalid Content-Type"));
    };
    let essence = value.split(';').next().unwrap_or_default().trim();
    if essence.is_empty() {
        return Err(unsupported_media_type("empty Content-Type"));
    }
    Ok(essence.to_string())
}

fn unsupported_media_type(message: &str) -> Response {
    (
        StatusCode::UNSUPPORTED_MEDIA_TYPE,
        Json(IpcBody::<()>::err(
            message.to_owned(),
            AttachmentError::UnsupportedMediaType.code(),
        )),
    )
        .into_response()
}

fn error_response(error: AttachmentError) -> Response {
    let status = match error {
        AttachmentError::Empty => StatusCode::BAD_REQUEST,
        AttachmentError::TooLarge { .. } => StatusCode::PAYLOAD_TOO_LARGE,
        AttachmentError::UnsupportedMediaType | AttachmentError::ContentTypeMismatch => {
            StatusCode::UNSUPPORTED_MEDIA_TYPE
        }
        AttachmentError::InvalidImage(_) => StatusCode::UNSUPPORTED_MEDIA_TYPE,
        AttachmentError::DimensionsTooLarge { .. } => StatusCode::UNPROCESSABLE_ENTITY,
        AttachmentError::Io(_) => StatusCode::INTERNAL_SERVER_ERROR,
    };
    log::warn!(
        target: "se_manager::remote_attachments",
        "operation=stage_attachment stable_code={} http_status={}",
        error.code(),
        status.as_u16()
    );
    (
        status,
        Json(IpcBody::<()>::err(error.to_string(), error.code())),
    )
        .into_response()
}

/// Shared route body limit. Exposed so `router.rs` and tests agree on the cap.
pub const BODY_LIMIT: usize = MAX_FILE_ATTACHMENT_BYTES;

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::to_bytes;
    use axum::http::HeaderValue;
    use std::fs;

    fn content_type(value: &'static str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(value));
        headers
    }

    async fn json_body(response: Response) -> serde_json::Value {
        let bytes = to_bytes(response.into_body(), usize::MAX)
            .await
            .expect("read body");
        serde_json::from_slice(&bytes).expect("json body")
    }

    #[tokio::test]
    async fn stages_pdf_and_sanitizes_percent_encoded_traversal_name() {
        let mut headers = content_type("application/pdf");
        headers.insert(
            FILENAME_HEADER,
            HeaderValue::from_static("..%2F..%2F%E6%8A%A5%E5%91%8A.pdf"),
        );
        let response = stage(headers, Bytes::from_static(b"%PDF-1.4 fixture")).await;
        assert_eq!(response.status(), StatusCode::OK);
        let json = json_body(response).await;
        assert_eq!(json["success"], serde_json::Value::Bool(true));
        assert_eq!(json["data"]["mime"], "application/pdf");
        assert_eq!(json["data"]["width"], 0);
        assert_eq!(json["data"]["height"], 0);
        assert_eq!(json["data"]["fileName"], "报告.pdf");
        let staged_path = json["data"]["path"].as_str().expect("absolute path");
        assert!(staged_path.starts_with('/'), "{staged_path}");
        assert!(staged_path.ends_with(".pdf"), "{staged_path}");
        assert_eq!(fs::read(staged_path).unwrap(), b"%PDF-1.4 fixture");
        let _ = fs::remove_file(staged_path);
    }

    #[tokio::test]
    async fn stages_text_with_default_name_when_header_is_absent() {
        let response = stage(
            content_type("text/plain; charset=utf-8"),
            Bytes::from_static(b"hello"),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let json = json_body(response).await;
        assert_eq!(json["data"]["mime"], "text/plain");
        assert_eq!(json["data"]["fileName"], "file.bin");
        let staged_path = json["data"]["path"].as_str().expect("absolute path");
        assert_eq!(fs::read(staged_path).unwrap(), b"hello");
        let _ = fs::remove_file(staged_path);
    }

    #[tokio::test]
    async fn rejects_missing_empty_and_invalid_content_type() {
        let response = stage(HeaderMap::new(), Bytes::from_static(b"x")).await;
        assert_eq!(response.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);

        let response = stage(content_type("   "), Bytes::from_static(b"x")).await;
        assert_eq!(response.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);

        let response = stage(content_type("no-slash-here"), Bytes::from_static(b"x")).await;
        assert_eq!(response.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);
        let json = json_body(response).await;
        assert_eq!(json["code"], "UNSUPPORTED_MEDIA_TYPE");
    }

    #[tokio::test]
    async fn rejects_empty_body_and_oversize_file() {
        let response = stage(content_type("application/pdf"), Bytes::new()).await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        let json = json_body(response).await;
        assert_eq!(json["code"], "EMPTY_BODY");

        let oversize = vec![b'a'; MAX_FILE_ATTACHMENT_BYTES + 1];
        let response = stage(
            content_type("application/octet-stream"),
            Bytes::from(oversize),
        )
        .await;
        assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
        let json = json_body(response).await;
        assert_eq!(json["code"], "PAYLOAD_TOO_LARGE");
    }

    #[tokio::test]
    async fn image_content_types_keep_the_strict_raster_path() {
        // image/png must not fall back to the generic file path.
        let response = stage(content_type("image/png"), Bytes::from_static(b"not a png")).await;
        assert_eq!(response.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);
        let json = json_body(response).await;
        assert_eq!(json["code"], "UNSUPPORTED_MEDIA_TYPE");
    }
}
