#!/usr/bin/env sh
# Builds matching_solver.wasm from the Rust source and copies it next to matching.cjs.
# Requires: rustup target add wasm32-unknown-unknown
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
cargo build --release --target wasm32-unknown-unknown --manifest-path "$here/matching-solver/Cargo.toml"
cp "$here/matching-solver/target/wasm32-unknown-unknown/release/matching_solver.wasm" "$here/../matching_solver.wasm"
echo 'matching_solver.wasm updated'
