//! Shared filesystem root-key and POSIX relative-path normalization helpers.
//!
//! Security contracts are intentionally separated:
//! - [`normalize_rel_strict`] rejects absolute paths, NUL bytes, empty paths, and `..` escapes.
//! - [`normalize_rel_preserving_parents`] keeps leading `..` segments for callers that must detect
//!   or compare traversal paths instead of silently dropping them.

use std::path::Path;

/// Canonicalize a project root path into a stable cross-module cache key.
///
/// Converts backslashes to `/`, strips Windows extended-length `//?/` prefixes, trims trailing
/// slashes, and lowercases only on Windows so case-sensitive filesystems never collide.
pub fn normalize_root_key(root: &Path) -> String {
    let canonical = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
    normalize_root_key_str(&canonical.to_string_lossy(), cfg!(windows))
}

fn normalize_root_key_str(raw: &str, lowercase: bool) -> String {
    let s = raw.replace('\\', "/");
    let stripped = s.strip_prefix("//?/").unwrap_or(&s);
    let trimmed = stripped.trim_end_matches('/');
    if lowercase {
        trimmed.to_ascii_lowercase()
    } else {
        trimmed.to_string()
    }
}

/// Fold POSIX-separated path segments strictly, returning `None` if `..` escapes past root.
pub(crate) fn fold_strict_rel_segments(raw: &str) -> Option<Vec<&str>> {
    let mut stack: Vec<&str> = Vec::new();
    for seg in raw.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                stack.pop()?;
            }
            s => stack.push(s),
        }
    }
    Some(stack)
}

/// Strictly normalize a project-relative POSIX path.
///
/// Rejects empty strings, NUL bytes, leading `/` (POSIX/UNC), Windows drive letters (`C:...`),
/// and `..` segments that escape past the project root.
pub fn normalize_rel_strict(raw: &str) -> Option<String> {
    let trimmed = raw.trim().replace('\\', "/");
    if trimmed.is_empty() || trimmed.contains('\0') {
        return None;
    }
    let bytes = trimmed.as_bytes();
    if trimmed.starts_with('/')
        || (bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':')
    {
        return None;
    }
    let stack = fold_strict_rel_segments(&trimmed)?;
    if stack.is_empty() {
        return None;
    }
    Some(stack.join("/"))
}

/// Leniently normalize a relative POSIX path while preserving leading `..` segments.
pub fn normalize_rel_preserving_parents(raw: &str) -> String {
    let s = raw.trim().replace('\\', "/");
    let mut parts: Vec<&str> = Vec::new();
    for seg in s.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                if parts.last().is_some_and(|&p| p != "..") {
                    parts.pop();
                } else {
                    parts.push("..");
                }
            }
            seg => parts.push(seg),
        }
    }
    parts.join("/")
}

/// Return the parent directory portion of a POSIX-normalized path, or `""` at root.
pub fn posix_dirname(rel: &str) -> &str {
    match rel.rfind('/') {
        Some(idx) => &rel[..idx],
        None => "",
    }
}

/// Join a POSIX directory and relative path under the strict contract.
pub fn posix_join_strict(dir: &str, rel: &str) -> Option<String> {
    if dir.is_empty() {
        normalize_rel_strict(rel)
    } else {
        normalize_rel_strict(&format!("{dir}/{rel}"))
    }
}

/// Join a POSIX directory and relative path while preserving leading `..` segments.
pub fn posix_join_preserving(dir: &str, rel: &str) -> String {
    if dir.is_empty() {
        normalize_rel_preserving_parents(rel)
    } else {
        normalize_rel_preserving_parents(&format!("{dir}/{rel}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn root_key_respects_platform_case_and_mixed_slashes() {
        assert_eq!(
            normalize_root_key_str(r"\\?\C:\Users\Demo\Repo\", true),
            "c:/users/demo/repo"
        );
        assert_eq!(
            normalize_root_key_str(r"C:\Users\Demo/Repo//", true),
            "c:/users/demo/repo"
        );
        assert_eq!(
            normalize_root_key_str("/home/User/Repo/", false),
            "/home/User/Repo"
        );
        assert_ne!(
            normalize_root_key_str("/home/Foo", false),
            normalize_root_key_str("/home/foo", false)
        );
    }

    #[test]
    fn strict_rel_rejects_absolute_drive_nul_empty_and_escape() {
        assert_eq!(normalize_rel_strict(r"src\a\..\b.ts").as_deref(), Some("src/b.ts"));
        assert_eq!(normalize_rel_strict("./a/./b.js").as_deref(), Some("a/b.js"));
        assert_eq!(normalize_rel_strict(""), None);
        assert_eq!(normalize_rel_strict("."), None);
        assert_eq!(normalize_rel_strict("a/b\0c"), None);
        assert_eq!(normalize_rel_strict("/etc/passwd"), None);
        assert_eq!(normalize_rel_strict(r"\\server\share\a"), None);
        assert_eq!(normalize_rel_strict("C:/Windows/System32"), None);
        assert_eq!(normalize_rel_strict("c:relative.js"), None);
        assert_eq!(normalize_rel_strict("../escape.js"), None);
        assert_eq!(normalize_rel_strict("a/../../escape.js"), None);
        // Non-drive colon prefix is allowed under strict ASCII drive-letter check.
        assert_eq!(normalize_rel_strict("1:foo.js").as_deref(), Some("1:foo.js"));
    }

    #[test]
    fn preserving_rel_keeps_leading_parents_and_collapses_inner() {
        assert_eq!(normalize_rel_preserving_parents("../a/./b/../c.js"), "../a/c.js");
        assert_eq!(normalize_rel_preserving_parents(r".\..\../x.ts"), "../../x.ts");
        assert_eq!(normalize_rel_preserving_parents("///./../a"), "../a");
        assert_eq!(normalize_rel_preserving_parents("./src//mod.rs"), "src/mod.rs");
        assert_eq!(normalize_rel_preserving_parents(""), "");
    }

    #[test]
    fn posix_dirname_and_joins_behave_consistently() {
        assert_eq!(posix_dirname("src/sub/a.js"), "src/sub");
        assert_eq!(posix_dirname("a.js"), "");
        assert_eq!(posix_join_strict("src/sub", "../a.js").as_deref(), Some("src/a.js"));
        assert_eq!(posix_join_strict("src", "../../a.js"), None);
        assert_eq!(posix_join_preserving("src", "../../a.js"), "../a.js");
        assert_eq!(posix_join_preserving("", "./a/b.js"), "a/b.js");
    }
}
