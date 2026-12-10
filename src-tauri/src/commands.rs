//! Tauri commands — the IPC surface the React frontend calls with `invoke()`.
//! These replace the Flask REST routes; there is no HTTP server anymore.
//!
//! Naming maps roughly onto the old routes:
//!   invoke('list_dir')       <- GET /api/projects/:id/browse
//!   invoke('read_file')      <- GET /api/file/:path
//!   invoke('parse_file')     <- (parsing half of the file routes)
//!   invoke('add_watch_root') <- POST /api/.../watches
//!   invoke('engine_status')  <- (new) drives the native menu status
//!   invoke('restart_engine') <- (new) native menu "Restart engine"

use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use tauri::{AppHandle, State};

use crate::engine::scan;
use crate::engine::types::{DirEntry, DocNode, EngineStatus};
use crate::engine::parse;
use crate::state::AppState;
use crate::store;

/// Run blocking filesystem/CPU work on a dedicated blocking thread so the
/// webview main thread stays responsive. Flattens the join error and the
/// command's own `Result` into one `Result<T, String>`.
async fn run_blocking<T, F>(f: F) -> Result<T, String>
where
    F: FnOnce() -> Result<T, String> + Send + 'static,
    T: Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
}

// ---------------------------------------------------------------------------
// Data reads ported from the Flask CRUD/browse routes. These read the same
// ~/.fileviewer JSON the Python app owns, so existing data shows immediately.
// ---------------------------------------------------------------------------

/// GET /api/groups -> the groups array.
#[tauri::command]
pub fn get_groups() -> Vec<Value> {
    store::groups()
}

/// Find every project that contains a path copied to the clipboard.
///
/// The input is forgiving: a plain project-relative path (`docs/reference/f.md`),
/// a project-prefixed one (`aube_mobile/docs/reference/f.md`), or even a GitHub
/// URL / path fragment with a multi-segment branch
/// (`https://github.com/org/aube_mobile/blob/feat/141-x/docs/reference/f.md`
/// or `aube_mobile/blob/feat/141-x/docs/reference/f.md`).
///
/// Rather than guess where the noise ends, we treat the input as a sequence of
/// path segments and, for each project, find the LONGEST trailing run of those
/// segments that is an actual file under the project root. That strips any
/// leading org/repo/`blob`/branch segments automatically, since they don't
/// exist as folders under the project root. Returns one match per project.
#[tauri::command]
pub async fn find_relative_path(rel: String) -> Result<Value, String> {
    run_blocking(move || {
        // Drop a scheme://host prefix if the input is a URL.
        let mut cleaned = rel.trim().to_string();
        if let Some(idx) = cleaned.find("://") {
            let after = &cleaned[idx + 3..];
            cleaned = after.splitn(2, '/').nth(1).unwrap_or("").to_string();
        }
        // Normalise separators and drop leading ./ and / and empty segments.
        let segments: Vec<&str> = cleaned
            .trim_start_matches("./")
            .split('/')
            .filter(|s| !s.is_empty() && *s != "." && *s != "..")
            .collect();
        if segments.is_empty() {
            return Ok(json!([]));
        }

        let mut matches = Vec::new();
        for group in store::groups() {
            let group_slug = group.get("slug").and_then(|v| v.as_str()).unwrap_or("");
            let group_title = group.get("title").and_then(|v| v.as_str()).unwrap_or("");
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
                // Longest trailing sub-path first: start index 0, then 1, ...
                for start in 0..segments.len() {
                    let candidate = segments[start..].join("/");
                    let full = root.join(&candidate);
                    if full.is_file() {
                        matches.push(json!({
                            "groupSlug": group_slug,
                            "groupTitle": group_title,
                            "subSlug": sp.get("slug").and_then(|v| v.as_str()).unwrap_or(""),
                            "subTitle": sp.get("title").and_then(|v| v.as_str()).unwrap_or(""),
                            "projectPath": path,
                            "fullPath": full.to_string_lossy(),
                            "name": full.file_name().and_then(|n| n.to_str()).unwrap_or(""),
                            "relPath": candidate,
                        }));
                        break; // longest match for this project wins
                    }
                }
            }
        }
        Ok(json!(matches))
    })
    .await
}

/// GET /api/settings -> merged settings object.
#[tauri::command]
pub fn get_settings() -> Value {
    store::settings()
}

/// The definitive grouped file-type list for the tree filter popup.
#[tauri::command]
pub fn get_file_type_groups() -> Value {
    crate::file_types::groups()
}

/// PUT /api/settings -> `{ success, settings }`.
#[tauri::command]
pub fn update_settings(updates: Value) -> Result<Value, String> {
    let settings = store::update_settings(updates)?;
    Ok(json!({ "success": true, "settings": settings }))
}

// --- Group / subproject CRUD (ported from the /api/groups routes) ---

#[tauri::command]
pub fn create_group(title: String) -> Result<Value, String> {
    if title.trim().is_empty() {
        return Err("Title is required".into());
    }
    let group = store::create_group(&title)?;
    Ok(json!({ "success": true, "group": group }))
}

#[tauri::command]
pub fn update_group(group_id: String, title: Option<String>) -> Result<Value, String> {
    let group = store::update_group(&group_id, title.as_deref())?;
    Ok(json!({ "success": true, "group": group }))
}

#[tauri::command]
pub fn delete_group(group_id: String) -> Result<Value, String> {
    store::delete_group(&group_id)?;
    Ok(json!({ "success": true }))
}

#[tauri::command]
pub fn create_subproject(group_id: String, data: Value) -> Result<Value, String> {
    let path = data.get("path").and_then(|v| v.as_str()).ok_or("Path is required")?;
    let title = data.get("title").and_then(|v| v.as_str());
    let description = data.get("description").and_then(|v| v.as_str());
    let project_type = data.get("type").and_then(|v| v.as_str());
    let sp = store::create_subproject(&group_id, path, title, description, project_type)?;
    Ok(json!({ "success": true, "subproject": sp }))
}

#[tauri::command]
pub fn update_subproject(
    group_id: String,
    sub_id: String,
    updates: Value,
) -> Result<Value, String> {
    let sp = store::update_subproject(&group_id, &sub_id, updates)?;
    Ok(json!({ "success": true, "subproject": sp }))
}

#[tauri::command]
pub fn delete_subproject(group_id: String, sub_id: String) -> Result<Value, String> {
    store::delete_subproject(&group_id, &sub_id)?;
    Ok(json!({ "success": true }))
}

/// GET /api/projects/:id/browse[/:subpath] -> `{ items: [...] }`.
///
/// `async` + `spawn_blocking`: the directory read runs on a blocking worker
/// thread so the webview's main thread never stalls (no beachball).
#[tauri::command]
pub async fn browse_project(
    project_id: String,
    subpath: Option<String>,
    extensions: Vec<String>,
) -> Result<Value, String> {
    run_blocking(move || {
        let allowed: std::collections::HashSet<String> = extensions.into_iter().collect();
        let root = store::project_path(&project_id).ok_or("Project not found")?;
        let dir = match subpath {
            Some(sp) if !sp.is_empty() => root.join(sp),
            _ => root,
        };
        let items = scan::browse(&dir, &store::excluded_folders(), &allowed).map_err(|e| e.to_string())?;
        Ok(json!({ "items": items }))
    })
    .await
}

/// GET /api/projects/:id/browse-all -> `{ cache, rootItems }`.
///
/// The recursive whole-project scan is the heaviest call; it MUST stay off the
/// main thread.
#[tauri::command]
pub async fn browse_all(project_id: String, extensions: Vec<String>) -> Result<Value, String> {
    run_blocking(move || {
        let allowed: std::collections::HashSet<String> = extensions.into_iter().collect();
        let root = store::project_path(&project_id).ok_or("Project not found")?;
        let (cache, root_items) = scan::browse_all(&root, &store::excluded_folders(), &allowed);
        Ok(json!({ "cache": cache, "rootItems": root_items }))
    })
    .await
}

/// GET /api/file/:path -> `{ tree, content, html, junit, type }`.
#[tauri::command]
pub async fn get_file(path: String) -> Result<Value, String> {
    run_blocking(move || {
        // Access check: file must live inside a watched project.
        let inside = store::all_project_paths().iter().any(|p| path.starts_with(p));
        if !inside {
            return Err("File not in watched project".into());
        }

        let content = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
        let ext = Path::new(&path)
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| format!(".{}", e.to_lowercase()))
            .unwrap_or_default();

        let tree = parse::parse(&ext, &content);
        let html = if ext == ".md" {
            Some(parse::markdown_to_html(&content))
        } else {
            None
        };

        Ok(json!({
            "tree": tree,
            "content": content,
            "html": html,
            "junit": Value::Null, // TODO(port): junit XML parsing
            "type": ext,
        }))
    })
    .await
}

/// GET /api/images?folder=... -> `{ folder, name, images: [...] }`.
/// Lists image files directly inside a folder (which must be within a project).
#[tauri::command]
pub async fn list_folder_images(folder: String) -> Result<Value, String> {
    run_blocking(move || {
        let sep = std::path::MAIN_SEPARATOR;
        let inside = store::all_project_paths()
            .iter()
            .any(|p| folder == *p || folder.starts_with(&format!("{p}{sep}")));
        if !inside {
            return Err("Folder not in watched project".into());
        }
        let dir = Path::new(&folder);
        if !dir.is_dir() {
            return Err("Folder not found".into());
        }
        let name = dir
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();
        let images = scan::list_images(dir);
        Ok(json!({ "folder": folder, "name": name, "images": images }))
    })
    .await
}

// --- Project watch CRUD + script refresh ---

/// The project's own (editable) watches.
#[tauri::command]
pub fn list_project_watches(project_id: String) -> Vec<Value> {
    store::project_watches(&project_id)
}

/// Resolved active watches for a project: global watches (respecting per-project
/// enable/disable overrides) tagged `source: "global"`, plus the project's own
/// enabled watches tagged `source: "project"`. Mirrors the Python route.
#[tauri::command]
pub fn get_project_watches(project_id: String) -> Result<Vec<Value>, String> {
    let sub = store::subproject(&project_id).ok_or("Project not found")?;
    let id_set = |key: &str| -> std::collections::HashSet<String> {
        sub.get(key)
            .and_then(|v| v.as_array())
            .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
            .unwrap_or_default()
    };
    let disabled = id_set("disabled_watches");
    let enabled_over = id_set("enabled_watches");

    let mut active: Vec<Value> = Vec::new();
    for mut gw in store::global_watches() {
        let wid = gw.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
        if disabled.contains(&wid) {
            continue;
        }
        let on = gw.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
        if on || enabled_over.contains(&wid) {
            gw["source"] = json!("global");
            active.push(gw);
        }
    }
    if let Some(pws) = sub.get("watches").and_then(|v| v.as_array()) {
        for pw in pws {
            if pw.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true) {
                let mut w = pw.clone();
                w["source"] = json!("project");
                active.push(w);
            }
        }
    }
    Ok(active)
}

/// Add a project watch; returns `{ success, watch }`.
#[tauri::command]
pub fn add_project_watch(project_id: String, watch: Value) -> Result<Value, String> {
    let stored = store::add_project_watch(&project_id, watch)?;
    Ok(json!({ "success": true, "watch": stored }))
}

/// Merge updates into a project watch.
#[tauri::command]
pub fn update_project_watch(
    project_id: String,
    watch_id: String,
    updates: Value,
) -> Result<Value, String> {
    store::update_project_watch(&project_id, &watch_id, updates)?;
    Ok(json!({ "success": true }))
}

/// Delete a project watch.
#[tauri::command]
pub fn delete_project_watch(project_id: String, watch_id: String) -> Result<Value, String> {
    store::delete_project_watch(&project_id, &watch_id)?;
    Ok(json!({ "success": true }))
}

/// Extract the issue/ticket number from a git branch name — the first run of
/// digits, e.g. `feat/123_blah` -> `123`. Runs a FIXED `git` command (explicit
/// args, no shell), so there's no arbitrary-command risk.
pub fn branch_issue(project_dir: &std::path::Path) -> Option<String> {
    let output = std::process::Command::new("git")
        .args(["rev-parse", "--abbrev-ref", "HEAD"])
        .current_dir(project_dir)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let branch = String::from_utf8_lossy(&output.stdout);
    let digits: String = branch
        .chars()
        .skip_while(|c| !c.is_ascii_digit())
        .take_while(|c| c.is_ascii_digit())
        .collect();
    if digits.is_empty() {
        None
    } else {
        Some(digits)
    }
}

/// The current git branch's issue number for a project (or null). Used by the
/// watch config UI to preview the branch-issue filter.
#[tauri::command]
pub async fn get_branch_issue(project_id: String) -> Result<Value, String> {
    run_blocking(move || {
        let root = store::project_path(&project_id).ok_or("Project not found")?;
        Ok(json!(branch_issue(&root)))
    })
    .await
}

// --- Global watch CRUD (writes settings.json) ---

/// Global watches from settings.json.
#[tauri::command]
pub fn get_global_watches() -> Vec<Value> {
    store::global_watches()
}

#[tauri::command]
pub fn add_global_watch(watch: Value) -> Result<Value, String> {
    let stored = store::add_global_watch(watch)?;
    Ok(json!({ "success": true, "watch": stored }))
}

#[tauri::command]
pub fn update_global_watch(watch_id: String, updates: Value) -> Result<Value, String> {
    store::update_global_watch(&watch_id, updates)?;
    Ok(json!({ "success": true }))
}

#[tauri::command]
pub fn delete_global_watch(watch_id: String) -> Result<Value, String> {
    store::delete_global_watch(&watch_id)?;
    Ok(json!({ "success": true }))
}

// --- Document notes (ported from the /api/notes routes) ---

/// GET /api/notes/:path -> the notes JSON (`{ notes: [...] }`).
#[tauri::command]
pub fn get_notes(file_path: String) -> Value {
    store::get_notes(&file_path)
}

/// PUT /api/notes/:path -> `{ success: true }`.
#[tauri::command]
pub fn save_notes(file_path: String, notes: Value) -> Result<Value, String> {
    store::save_notes(&file_path, notes)?;
    Ok(json!({ "success": true }))
}

// --- Favourites (ported from the /api/favourites routes) ---

/// GET /api/favourites -> `{ favourites: [...] }`.
#[tauri::command]
pub fn get_favourites() -> Value {
    json!({ "favourites": store::favourites() })
}

/// POST /api/favourites -> `{ success, favourites }`.
#[tauri::command]
pub fn add_favourite(path: String) -> Result<Value, String> {
    let favourites = store::add_favourite(&path)?;
    Ok(json!({ "success": true, "favourites": favourites }))
}

/// DELETE /api/favourites -> `{ success, favourites }`.
#[tauri::command]
pub fn remove_favourite(path: String) -> Result<Value, String> {
    let favourites = store::remove_favourite(&path)?;
    Ok(json!({ "success": true, "favourites": favourites }))
}

/// GET /api/projects/:id/favourite-files -> `{ files: [...] }`.
/// Resolves favourited paths that live under the project into file items.
#[tauri::command]
pub async fn get_favourite_files(project_id: String) -> Result<Value, String> {
    run_blocking(move || {
        let root = store::project_path(&project_id).ok_or("Project not found")?;
        let root_str = root.to_string_lossy().to_string();
        let sep = std::path::MAIN_SEPARATOR;

        let mut items = Vec::new();
        for path in store::favourites() {
            let under = path == root_str || path.starts_with(&format!("{root_str}{sep}"));
            if !under {
                continue;
            }
            match scan::file_item(Path::new(&path)) {
                Some(item) => items.push(item),
                None => continue,
            }
        }
        // Most recently modified first.
        items.sort_by(|a, b| {
            b.modified
                .partial_cmp(&a.modified)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        Ok(json!({ "files": items }))
    })
    .await
}

/// PUT /api/file/:path -> `{ success }`. Writes text content to a file that
/// lives inside a watched project.
#[tauri::command]
pub async fn save_file(path: String, content: String) -> Result<Value, String> {
    run_blocking(move || {
        let inside = store::all_project_paths().iter().any(|p| path.starts_with(p));
        if !inside {
            return Err("File not in watched project".into());
        }
        std::fs::write(&path, content).map_err(|e| e.to_string())?;
        Ok(json!({ "success": true }))
    })
    .await
}

/// GET /api/projects/:id/watched-files -> `{ watches: [{ watch, files }] }`.
///
/// Resolves the project's active watches (global watches minus per-project
/// disables plus per-project enables, then project-specific watches), then for
/// each one lists the document files in its subfolder matching its glob
/// pattern. Mirrors the Python get_watched_files.
#[tauri::command]
pub async fn get_watched_files(project_id: String) -> Result<Value, String> {
    use crate::engine::types::TEXT_EXTENSIONS;
    use glob::{MatchOptions, Pattern};

    run_blocking(move || {
        let sub = store::subproject(&project_id).ok_or("Project not found")?;
        let root = PathBuf::from(sub.get("path").and_then(|v| v.as_str()).ok_or("Project has no path")?);

        // String set from a subproject array field (disabled_watches / enabled_watches).
        let id_set = |key: &str| -> std::collections::HashSet<String> {
            sub.get(key)
                .and_then(|v| v.as_array())
                .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
                .unwrap_or_default()
        };
        let disabled = id_set("disabled_watches");
        let enabled_over = id_set("enabled_watches");

        // Resolve active watches.
        let mut active: Vec<Value> = Vec::new();
        for gw in store::global_watches() {
            let wid = gw.get("id").and_then(|v| v.as_str()).unwrap_or("");
            if disabled.contains(wid) {
                continue;
            }
            let globally_on = gw.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
            if globally_on || enabled_over.contains(wid) {
                active.push(gw);
            }
        }
        if let Some(pws) = sub.get("watches").and_then(|v| v.as_array()) {
            for pw in pws {
                // Project watches default to enabled unless explicitly false.
                if pw.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true) {
                    active.push(pw.clone());
                }
            }
        }

        // Case-insensitive fnmatch, matching Python's fnmatch on macOS.
        let opts = MatchOptions { case_sensitive: false, ..Default::default() };

        // Branch-issue watches derive their pattern from the current git branch.
        let issue = branch_issue(&root);

        let mut results = Vec::new();
        for watch in active {
            let subfolder = watch.get("subfolder").and_then(|v| v.as_str()).unwrap_or("");
            let subfolder = subfolder.trim_matches('/');
            let branch_mode = watch.get("branch_issue").and_then(|v| v.as_bool()).unwrap_or(false);

            // The effective pattern: `<issue>*` for branch watches (none -> no match).
            let pattern: String = if branch_mode {
                match &issue {
                    Some(n) => format!("{n}*"),
                    None => {
                        results.push(json!({ "watch": watch, "files": [] }));
                        continue;
                    }
                }
            } else {
                watch.get("pattern").and_then(|v| v.as_str()).unwrap_or("*").to_string()
            };

            let search = if subfolder.is_empty() { root.clone() } else { root.join(subfolder) };

            let mut files: Vec<crate::engine::types::FileItem> = Vec::new();
            if search.is_dir() {
                let pat = Pattern::new(&pattern).ok();
                if let Ok(rd) = std::fs::read_dir(&search) {
                    for entry in rd.flatten() {
                        let path = entry.path();
                        let Ok(meta) = entry.metadata() else { continue };
                        if !meta.is_file() {
                            continue;
                        }
                        let name = entry.file_name().to_string_lossy().to_string();
                        let ext = path
                            .extension()
                            .and_then(|e| e.to_str())
                            .map(|e| format!(".{}", e.to_lowercase()))
                            .unwrap_or_default();
                        if !TEXT_EXTENSIONS.contains(&ext.as_str()) {
                            continue;
                        }
                        let matches = pat.as_ref().map(|p| p.matches_with(&name, opts)).unwrap_or(false);
                        if !matches {
                            continue;
                        }
                        if let Some(item) = scan::file_item(&path) {
                            files.push(item);
                        }
                    }
                }
                // Newest first.
                files.sort_by(|a, b| {
                    b.modified.partial_cmp(&a.modified).unwrap_or(std::cmp::Ordering::Equal)
                });
            }

            results.push(json!({ "watch": watch, "files": files }));
        }

        Ok(json!({ "watches": results }))
    })
    .await
}

// ---------------------------------------------------------------------------
// Engine commands (generic file access, watching, status).
// ---------------------------------------------------------------------------

/// Browse the immediate children of a folder, using the cache when warm.
#[tauri::command]
pub async fn list_dir(path: String, state: State<'_, AppState>) -> Result<Vec<DirEntry>, String> {
    if let Some(hit) = state.cache.get(&path) {
        return Ok(hit);
    }
    let cache = state.cache.clone();
    let p = path.clone();
    let entries = run_blocking(move || {
        scan::list_dir(Path::new(&p)).map_err(|e| e.to_string())
    })
    .await?;
    cache.put(path, entries.clone());
    Ok(entries)
}

/// Return a file's raw text content.
#[tauri::command]
pub async fn read_file(path: String) -> Result<String, String> {
    run_blocking(move || std::fs::read_to_string(&path).map_err(|e| e.to_string())).await
}

/// Parse a file into a document tree, dispatching on its extension.
#[tauri::command]
pub fn parse_file(path: String) -> Result<Vec<DocNode>, String> {
    let content = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
    let ext = PathBuf::from(&path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| format!(".{}", e.to_lowercase()))
        .unwrap_or_default();
    Ok(parse::parse(&ext, &content))
}

/// Watch the given project's folder for live changes, replacing any previous
/// watch. The frontend calls this when the open project changes; fs changes
/// then arrive as `fs-change` events and refresh the tree.
#[tauri::command]
pub fn watch_project(
    project_id: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<EngineStatus, String> {
    let root = store::project_path(&project_id).ok_or("Project not found")?;
    state.watch_only(&app, root).map_err(|e| e.to_string())?;
    Ok(state.status())
}

/// Add a folder to the watch/serve set and start watching it.
#[tauri::command]
pub fn add_watch_root(
    path: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<EngineStatus, String> {
    state
        .add_root(&app, PathBuf::from(path))
        .map_err(|e| e.to_string())?;
    Ok(state.status())
}

/// Current engine health (also used by the native menu status item).
#[tauri::command]
pub fn engine_status(state: State<'_, AppState>) -> EngineStatus {
    state.status()
}

/// Restart the engine: clear cache, re-arm watchers, reset uptime.
#[tauri::command]
pub fn restart_engine(app: AppHandle, state: State<'_, AppState>) -> Result<EngineStatus, String> {
    state.restart(&app).map_err(|e| e.to_string())?;
    Ok(state.status())
}
