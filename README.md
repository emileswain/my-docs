# my-docs

A project-based document viewer for browsing the Markdown, JSON, YAML, and XML
files across all your projects on your filesystem — as a native desktop app.

It's a [Tauri](https://tauri.app) app: a Rust core does the filesystem work
(scanning, watching, parsing) and a React + TypeScript frontend renders it. The
frontend talks to the Rust core directly over Tauri's `invoke()` IPC — there is
no HTTP server and no browser involved.

## Why

I was using MkDocs to review Markdown files but needed to review docs across
multiple projects without spinning up a separate server for each. This started
life as a Flask + React web app; it's since been rebuilt as an all-Rust/Tauri
desktop app. (The old Flask lineage is preserved on the `archive/flask-*` git
tags.)

## Documentation

For more detailed documentation, see [docs/README.md](docs/README.md), and
[docs/reference/architecture.md](docs/reference/architecture.md) for the
"three doors" (Tauri / HTTP / MCP) architecture direction.

## Features

- Native desktop app — no server, no browser
- Browse Markdown, JSON, YAML, `.mmd`, and XML (incl. JUnit) across many projects
- Live filesystem watching with incremental, per-folder tree updates
- Tree-view navigation of a Markdown document's headings
- Groups of projects, per-project watches, favourites, an image viewer
- `mydocs://` deep links that open a file in the right project (see below)
- A top-bar clipboard path finder: copy a relative path, find it across projects
- Dark / light theming

## Prerequisites

- [Node.js](https://nodejs.org/) — frontend build + Tauri CLI
- [Rust](https://rustup.rs/) — the app core (stable toolchain)
- Platform toolchain for Tauri (on macOS, Xcode command-line tools)

## Install dependencies

```bash
make install
```

This installs the root JS deps (the Tauri CLI) and the frontend deps.

## Usage

### Development

```bash
make dev
```

Runs the Tauri shell with the Vite dev server (hot reload). Equivalent to
`npm run tauri -- dev`.

### Build a release app

```bash
make build
```

Produces a bundle under `src-tauri/target/release/bundle/` — on macOS a
`my-docs.app` and a `.dmg`. Install by copying the `.app` into `/Applications`.
Equivalent to `npm run tauri -- build`.

## `mydocs://` deep links

The app registers the `mydocs://` URL scheme. A link names a **project** by its
name/folder, followed by a path relative to that project's root:

```
mydocs://<project>/<relative/path/to/file.md>
```

For example `mydocs://aube_device/docs/reference/file.md` opens
`docs/reference/file.md` in the `aube_device` project. The project name is
matched case-insensitively against each project's slug, folder name, and title
(so `aube_device`, `aube-device`, and `AubeDevice` all resolve). If no project
matches, the app reports "project not found".

Test one from a terminal:

```bash
open "mydocs://<project>/<relative/path>"
```

## Data

Projects, settings, favourites, and notes are stored in `~/.fileviewer/`
(`projects.json`, `settings.json`, …) — the same files the original app used,
so existing data is picked up as-is.

## Project structure

```
.
├── frontend/              # React + TypeScript + Vite UI
│   └── src/
│       ├── components/     # UI (FileTree, viewers, common, admin, …)
│       ├── hooks/          # State/business logic (useFileTree, …)
│       ├── services/       # invoke() wrappers (fileService, eventService, …)
│       ├── store/          # Zustand stores
│       └── types/
├── src-tauri/             # Rust app core
│   ├── src/
│   │   ├── lib.rs          # Tauri setup: menu, deep link, watchers
│   │   ├── commands.rs     # IPC commands (invoke targets)
│   │   ├── menu.rs         # Native menu bar
│   │   ├── engine/         # scan / watch / cache / parse
│   │   └── store.rs        # reads ~/.fileviewer JSON
│   └── tauri.conf.json
├── docs/                  # Documentation + sample content
└── Makefile
```

The frontend keeps a clean separation of concerns: components (UI) → hooks
(logic) → services (`invoke()` calls into Rust) → stores (Zustand state).
