.PHONY: help install dev build run clean

help:
	@echo "my-docs — Tauri desktop app (Rust + React)"
	@echo ""
	@echo "  make install  - Install JS dependencies (root + frontend)"
	@echo "  make dev       - Run the app in dev mode (Tauri shell + Vite HMR)"
	@echo "  make build     - Build the release bundle (.app + .dmg)"
	@echo "  make run       - Alias for 'make dev'"
	@echo "  make clean     - Remove build artifacts (frontend/dist, Cargo target)"

install:
	npm install
	npm --prefix frontend install

dev:
	npm run tauri -- dev

build:
	npm run tauri -- build

run: dev

clean:
	rm -rf frontend/dist
	cargo clean --manifest-path src-tauri/Cargo.toml
