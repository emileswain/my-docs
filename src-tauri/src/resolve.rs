//! Shared path resolution: map a copied/pasted path to the project(s) that
//! contain it. Used by both the `find_relative_path` IPC command (clipboard
//! finder) and the local HTTP "open in app" server.
//!
//! The input is forgiving — a plain relative path (`docs/reference/f.md`), a
//! project-prefixed one (`aube_mobile/docs/reference/f.md`), or a GitHub URL /
//! fragment with a multi-segment branch
//! (`https://github.com/org/aube_mobile/blob/feat/141-x/docs/reference/f.md`).
//! For each project we take the LONGEST trailing run of path segments that is
//! an actual file under the project root, which strips leading
//! org/repo/`blob`/branch noise automatically.

use serde::Serialize;
use std::path::Path;

use crate::store;

/// One project that contains the requested path. Field names are camelCase to
/// match what the frontend expects (deep-link route + popup).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Match {
    pub group_slug: String,
    pub group_title: String,
    pub sub_slug: String,
    pub sub_title: String,
    pub project_path: String,
    pub full_path: String,
    pub name: String,
    pub rel_path: String,
}

/// Lowercase and strip non-alphanumerics, so loose names compare equal
/// (`aube_device` == `aube-device` == `AubeDevice`).
fn normalize(s: &str) -> String {
    s.chars().filter(|c| c.is_ascii_alphanumeric()).flat_map(|c| c.to_lowercase()).collect()
}

/// Split a possibly-URL path into clean segments (scheme/host dropped).
fn segments(input: &str) -> Vec<String> {
    let mut cleaned = input.trim().to_string();
    if let Some(idx) = cleaned.find("://") {
        let after = &cleaned[idx + 3..];
        cleaned = after.splitn(2, '/').nth(1).unwrap_or("").to_string();
    }
    cleaned
        .trim_start_matches("./")
        .split('/')
        .filter(|s| !s.is_empty() && *s != "." && *s != "..")
        .map(String::from)
        .collect()
}

/// Every project that contains the requested path (longest trailing match per
/// project).
pub fn find_in_projects(input: &str) -> Vec<Match> {
    let segs = segments(input);
    if segs.is_empty() {
        return Vec::new();
    }

    let mut matches = Vec::new();
    for group in store::groups() {
        let group_slug = group.get("slug").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let group_title = group.get("title").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let subs = match group.get("subprojects").and_then(|s| s.as_array()) {
            Some(s) => s,
            None => continue,
        };
        for sp in subs {
            let path = sp.get("path").and_then(|v| v.as_str()).unwrap_or("");
            if path.is_empty() {
                continue;
            }
            let root = Path::new(path);
            for start in 0..segs.len() {
                let candidate = segs[start..].join("/");
                let full = root.join(&candidate);
                if full.is_file() {
                    matches.push(Match {
                        group_slug: group_slug.clone(),
                        group_title: group_title.clone(),
                        sub_slug: sp.get("slug").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                        sub_title: sp.get("title").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                        project_path: path.to_string(),
                        full_path: full.to_string_lossy().to_string(),
                        name: full.file_name().and_then(|n| n.to_str()).unwrap_or("").to_string(),
                        rel_path: candidate,
                    });
                    break; // longest match for this project wins
                }
            }
        }
    }
    matches
}

/// The single best project to open for this input: prefer one whose project
/// identifier (slug / folder name / title) matches the first path segment;
/// otherwise the first match found.
pub fn best_match(input: &str) -> Option<Match> {
    let matches = find_in_projects(input);
    let first = segments(input).into_iter().next().map(|s| normalize(&s)).unwrap_or_default();
    if !first.is_empty() {
        if let Some(m) = matches.iter().find(|m| {
            let folder = Path::new(&m.project_path)
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("");
            normalize(&m.sub_slug) == first || normalize(&m.sub_title) == first || normalize(folder) == first
        }) {
            return Some(m.clone());
        }
    }
    matches.into_iter().next()
}
