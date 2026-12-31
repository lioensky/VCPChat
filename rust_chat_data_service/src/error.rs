use axum::{
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use serde::Serialize;
use thiserror::Error;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConflictKind {
    Generic,
    StaleRevision,
    PendingIntent,
    MessageStreaming,
    TopicBusy,
    TopicArchived,
}

#[derive(Debug, Error)]
pub enum ServiceError {
    #[error("invalid request: {0}")]
    InvalidRequest(String),

    #[error("authentication failed")]
    Unauthorized,

    #[error("entity not found: {0}")]
    NotFound(String),

    #[error("{message}")]
    CodedNotFound { code: &'static str, message: String },

    #[error("ambiguous identity: {0}")]
    Ambiguous(String),

    #[error("{0}")]
    Conflict(String),

    #[error("{message}")]
    TypedConflict { kind: ConflictKind, message: String },

    #[error("{message}")]
    CodedConflict { code: &'static str, message: String },

    #[error("attachments missing from store")]
    AttachmentMissing { missing_hashes: Vec<String> },

    #[error("search is unavailable: {0}")]
    SearchUnavailable(String),

    #[error("service is busy")]
    Busy,

    #[error("{0:#}")]
    Internal(#[source] anyhow::Error),
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ErrorBody {
    error: ErrorDetail,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ErrorDetail {
    code: &'static str,
    message: String,
    retryable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    missing_hashes: Option<Vec<String>>,
}

impl ServiceError {
    pub fn internal(error: impl Into<anyhow::Error>) -> Self {
        Self::Internal(error.into())
    }

    pub fn typed_conflict(kind: ConflictKind, message: impl Into<String>) -> Self {
        Self::TypedConflict {
            kind,
            message: message.into(),
        }
    }

    pub fn conflict_kind(&self) -> Option<ConflictKind> {
        match self {
            Self::TypedConflict { kind, .. } => Some(*kind),
            Self::Conflict(_) => Some(ConflictKind::Generic),
            _ => None,
        }
    }

    #[cfg(test)]
    pub fn is_conflict(&self) -> bool {
        matches!(
            self,
            Self::Conflict(_) | Self::TypedConflict { .. } | Self::CodedConflict { .. }
        )
    }

    fn response_parts(&self) -> (StatusCode, &'static str, bool, String, Option<Vec<String>>) {
        match self {
            Self::InvalidRequest(message) => (
                StatusCode::BAD_REQUEST,
                "INVALID_REQUEST",
                false,
                message.clone(),
                None,
            ),
            Self::Unauthorized => (
                StatusCode::UNAUTHORIZED,
                "UNAUTHORIZED",
                false,
                "authentication failed".to_string(),
                None,
            ),
            Self::NotFound(message) => (
                StatusCode::NOT_FOUND,
                "NOT_FOUND",
                false,
                message.clone(),
                None,
            ),
            Self::CodedNotFound { code, message } => {
                (StatusCode::NOT_FOUND, code, false, message.clone(), None)
            }
            Self::Ambiguous(message) => (
                StatusCode::CONFLICT,
                "AMBIGUOUS_IDENTITY",
                false,
                message.clone(),
                None,
            ),
            Self::Conflict(message) | Self::TypedConflict { message, .. } => (
                StatusCode::CONFLICT,
                "CONFLICT",
                false,
                message.clone(),
                None,
            ),
            Self::CodedConflict { code, message } => {
                (StatusCode::CONFLICT, code, false, message.clone(), None)
            }
            Self::AttachmentMissing { missing_hashes } => (
                StatusCode::UNPROCESSABLE_ENTITY,
                "attachment_missing",
                false,
                format!(
                    "附件尚未上传或已被清理，缺少 {} 个哈希",
                    missing_hashes.len()
                ),
                Some(missing_hashes.clone()),
            ),
            Self::SearchUnavailable(message) => (
                StatusCode::SERVICE_UNAVAILABLE,
                "SEARCH_UNAVAILABLE",
                true,
                message.clone(),
                None,
            ),
            Self::Busy => (
                StatusCode::TOO_MANY_REQUESTS,
                "SERVICE_BUSY",
                true,
                "service is busy".to_string(),
                None,
            ),
            Self::Internal(error) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                "INTERNAL_ERROR",
                true,
                format!("{error:#}"),
                None,
            ),
        }
    }
}

impl IntoResponse for ServiceError {
    fn into_response(self) -> Response {
        if let Self::Internal(error) = &self {
            tracing::error!(error = ?error, "request failed with internal error");
        }

        let (status, code, retryable, message, missing_hashes) = self.response_parts();
        (
            status,
            Json(ErrorBody {
                error: ErrorDetail {
                    code,
                    message,
                    retryable,
                    missing_hashes,
                },
            }),
        )
            .into_response()
    }
}

impl From<anyhow::Error> for ServiceError {
    fn from(value: anyhow::Error) -> Self {
        Self::Internal(value)
    }
}

impl From<rusqlite::Error> for ServiceError {
    fn from(value: rusqlite::Error) -> Self {
        Self::Internal(value.into())
    }
}

impl From<tantivy::TantivyError> for ServiceError {
    fn from(value: tantivy::TantivyError) -> Self {
        Self::Internal(value.into())
    }
}

pub type ServiceResult<T> = Result<T, ServiceError>;
