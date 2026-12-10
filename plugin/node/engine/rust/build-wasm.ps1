# Builds matching_solver.wasm from the Rust source and copies it next to matching.cjs.
# Requires: rustup target add wasm32-unknown-unknown
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
cargo build --release --target wasm32-unknown-unknown --manifest-path (Join-Path $here 'matching-solver/Cargo.toml')
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Copy-Item (Join-Path $here 'matching-solver/target/wasm32-unknown-unknown/release/matching_solver.wasm') (Join-Path $here '../matching_solver.wasm') -Force
Write-Host 'matching_solver.wasm updated'
