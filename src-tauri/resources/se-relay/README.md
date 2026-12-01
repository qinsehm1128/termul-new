# Bundled `se-relay` binaries

Release builds populate this directory with static Linux `se-relay` binaries
(`se-relay-linux-x86_64` and `se-relay-linux-x86_64.sha256`) produced by
`build-se-relay-linux` in `.github/workflows/release.yml`.

For local development, either run `scripts/build-se-relay.sh` to build the
binary into this directory, set `SE_RELAY_BIN_DIR`, or rely on the runtime
GitHub Release download fallback cached under `~/.se-manager/se-relay/`.

This file keeps the directory present on clean checkouts so Tauri resource
bundling succeeds even when binaries have not been built locally.
