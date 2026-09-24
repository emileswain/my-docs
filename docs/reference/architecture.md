# Suite Architecture Reference

Status: **draft / thinking-in-progress** · Tracking issue: [#1](https://github.com/emileswain/my-docs/issues/1)

This document captures the target architecture for MyDocs and, more broadly, for a
suite of products (MyDocs, Artiste, Raccord) that share a common shape: an
agentic-workflow backend with an interactive UI, talking to data through
interchangeable providers.

It is a living reference. Decisions here are directional, not final.

## Guiding principle: define the contract, not the transport

The UI must connect to data **agnostically**, through an interfaced provider. The
transport (in-process Rust call vs HTTP) is an implementation detail chosen at
runtime, not a fork in the codebase.

The contract is the source of truth. The Rust in-process adapter, the HTTP
adapter, and any mock adapter are all generated from / conform to that one
contract, so they cannot drift.

## The three seams

1. **`DataProvider` (UI ↔ core port)** — business logic (stores, repos, view-models) depends only on a typed `DataProvider` interface. Adapters:
   - `RustProvider` → Tauri `invoke()` → in-process Rust (microseconds, no socket)
   - `HttpProvider` → `fetch()` → REST → app-server (network, real web API)
   - `MockProvider` → tests / Storybook / offline
2. **Rust domain/transport split** — domain logic lives in plain functions/modules; `#[tauri::command]` and Axum handlers are thin wrappers over the *same* functions.
3. **`Repository` (core ↔ storage port)** — storage forks by deployment (local files / SQLite vs Postgres / object storage) behind one trait.

## One core, three doors

There is a single Rust core per product. It knows nothing about HTTP, Tauri, or
MCP. Three thin transport crates each expose it differently:

```
                    ┌─────────────────────────────┐
                    │   Rust CORE (the domain)     │
                    │  fn list_docs(actor, query)  │
                    │  Auth + ownership live HERE.  │
                    └─────────────────────────────┘
                        ▲          ▲          ▲
        ┌───────────────┘          │          └───────────────┐
┌───────────────┐        ┌──────────────────┐       ┌──────────────────┐
│ Tauri commands │        │  Axum HTTP server │       │   MCP server     │
│ → direct UI    │        │ → web UI / cloud  │       │ → Claude/agents  │
└───────────────┘        └──────────────────┘       └──────────────────┘
```

Each door is ~20 lines of glue: deserialize a request, call a domain function,
serialize the result. One binary can host all three doors at once (desktop:
Tauri webview + a local Axum port + MCP, all sharing the core); a headless cloud
build compiles the core without the Tauri shell.

**The discipline that keeps this honest:** transport crates contain no logic and
no decisions — only translation. Auth and ownership are enforced in the core, so
the direct-call path is never a backdoor and the three doors never diverge.

## Layering: shared core, product cores, shared UI

Most products in the suite need the same foundational capability: disk access,
folder permissions, discovering and reading/writing `*.config` files. That is
shared code, layered beneath product-specific business logic.

```
crates/
  core-core/       ← disk access, folder permissions, config discovery,
                     read/write, actor/identity, the Repository trait.
                     Product-agnostic. No business logic.
    ↑ linked into
  mydocs-core/     ← MyDocs business logic on top of core-core
  artiste-core/    ← Artiste business logic on top of core-core
  raccord-core/    ← Raccord business logic on top of core-core
    ↑ exposed by
  <product>-tauri/   ← Tauri shell + command wrappers → product-core
  <product>-server/  ← Axum HTTP wrappers → product-core
  <product>-mcp/     ← MCP tool wrappers → product-core
```

Frontend mirrors this:

```
packages/
  ui-core/         ← same UI implementation, components, interaction
                     strategies, the DataProvider client. One codebase.
  design-system/   ← Raccord-derived UI kit / interaction model
    ↑ configured per product by
  <product> theme  ← same design-system implementation, different
                     configuration (tokens, theme). NOT different code.
```

Key idea: **same UI implementation and strategies, different design system
configuration.** Products differ by config, not by forked components.

## `product-core` plugs into `core-core` at the CODE level, not runtime

"Plug in the product business logic" is a **compile-time / linking** idea, not a
running-plugin-server idea. `product-core` depends on `core-core` as a library.
There is no shared daemon that products register into at runtime (see
multi-install below for why).

## Rust vs Python — where each belongs

Rust owns everything latency- or correctness-sensitive: file representation,
parsing, caching, indexing, search, the app-server, the MCP server, auth,
ownership, domain logic.

Python earns its place only for actual ML/AI **compute** that lives in the Python
ecosystem:

- Running or fine-tuning custom models (PyTorch, diffusers, transformers)
- ComfyUI (already Python) — talk to it as a service, do not rewrite it
- Heavy data-science / embedding pipelines with Python-only libraries

Rules of thumb:

- Orchestration, I/O, serving, MCP → **Rust**
- Model execution / ML libraries → **Python**, as an isolated worker service Rust delegates to over HTTP/gRPC, never in-process
- Calling a hosted LLM API → **Rust** (no Python needed; it is just an HTTP client)

For MyDocs specifically: likely **zero Python** unless/until local models are run.
For Artiste: ComfyUI forces Python into the picture, but as a delegated service.

## Multi-install strategy: multiple instances, shared libraries

Question: a user might install only MyDocs, or MyDocs + Artiste. How do multiple
installs coordinate? One shared core server that products plug into, or separate
instances?

**Decision: each product is its own process/instance. Sharing happens through
linked libraries (`core-core`, `ui-core`), not through a shared running daemon.**

Why multiple instances win for desktop apps:

- **Versioning** — MyDocs and Artiste can depend on different `core-core` versions. A shared daemon forces lockstep upgrades.
- **Lifecycle ownership** — no ambiguity over who starts/owns/restarts a shared server, or what happens when it crashes (single point of failure for every product).
- **Security boundaries** — each product's process holds only its own permissions and data.
- **Simplicity** — no IPC layer, no service discovery, no registration protocol between products. A shared daemon is microservices-in-a-box, an antipattern here.

What is genuinely singleton (locks and storage, not servers):

- **Single-instance-per-product guard** — prevent opening MyDocs twice. This is a lock/named-mutex, not a server.
- **Shared state across products** (e.g. a shared workspace registry) — lives in shared storage with file locking / SQLite, read by each process. Not a shared server.
- **Inter-app messaging** (e.g. Artiste hands a UI spec to MyDocs) — prefer async via files/events over a live shared daemon.

The one legitimate shared **service**: an expensive-to-run resource such as a
local model server or ComfyUI (GPU, slow startup). That is discovered by
port/socket and delegated to — consistent with the Rust/Python split above. It is
the *expensive compute* that is shared as a service, never the business logic.

## Deployment topologies (unlocked by the seams, not extra rewrites)

- **Desktop (today):** Tauri shell + `RustProvider`, Rust in-process. Fast file I/O, caching.
- **Web / browser:** same frontend bundle + `HttpProvider` → Axum server running the core.
- **Cloud:** the Axum server is the cloud backend. Containerize the headless core, add auth. Desktop can become a thin client by swapping `RustProvider` → `HttpProvider` + base URL.

Provider selection is a **runtime composition decision in one place** (a factory
reading config/env), not compile-time `#[cfg]` scattered around.

## Multi-user

Single-user-local and multi-user-cloud differ genuinely. The provider seam
survives, but two things enter the core early, even in desktop-only builds:

- **Identity in the domain layer** — every operation carries a `who` (`actor`/`user_id`), hardcoded to `local-user` on desktop.
- **Ownership & authorization in the core** — enforced identically across all doors.

Real-time collaboration (two people in one doc: CRDTs, presence, websockets) is a
much larger commitment and is **explicitly deferred** until a real use case
demands it. Design so identity/ownership exist; do not build collaborative editing
yet.

## Suite unification: monorepo of shared packages, not one fused app

Bring MyDocs / Artiste / Raccord under one roof as a **monorepo with shared
packages** (`provider-contract`, `ui-core`, `design-system`, `auth`, `core-core`),
where each app stays independently runnable and deployable. Do **not** fuse them
into a single program — that couples three release cycles and failure modes.

Highest-leverage unifications:

- **Raccord's UI as the shared frontend paradigm** — one interaction model for agent ↔ human experiences, adopted by all three via `ui-core` + per-product design-system config.
- **Artiste designing the suite's UI** — a *design-time* input (produces Figma / markdown UI specs), not a runtime dependency of the other apps.

## Next concrete steps

1. Carve `mydocs-core` out of the current Tauri code — pure internal refactor, no behavior change, unlocks all three doors.
2. Introduce the `DataProvider` interface in the TS business logic; route the existing app through it (`RustProvider` only). Add a `MockProvider` and cover business logic with tests.
3. Stand up a throwaway Axum server wrapping 2–3 core functions + `HttpProvider`; prove the *same UI* runs in a plain browser over HTTP.
4. Decide the contract-generation approach (`tauri-specta` / `ts-rs`).

## Open questions

- Exact boundary of `core-core` vs `product-core` (where does config-file *schema* knowledge live?).
- Contract-generation tool choice and how the HTTP door reuses generated types.
- Shape of the shared workspace registry, if products need to see each other's data.
