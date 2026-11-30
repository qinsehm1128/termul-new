#!/usr/bin/env bash
# Build the `se-relay` binary.
#
# Two modes:
#
#   native   build `se-relay` for the current host with the local Rust toolchain
#            (fast; produces a binary linked against the host libc).
#
#   docker   build a fully static musl binary for a Linux architecture using a
#            `messense/rust-musl-cross` image (reproducible; works from macOS).
#
# Outputs land in `src-tauri/resources/se-relay/`:
#   se-relay-linux-x86_64        (+ .sha256)
#   se-relay-linux-aarch64       (+ .sha256)
#
# Usage:
#   scripts/build-se-relay.sh                 # native build for this host
#   scripts/build-se-relay.sh --target all    # docker build for both Linux arches
#   scripts/build-se-relay.sh --target x86_64-unknown-linux-musl
#   scripts/build-se-relay.sh --target aarch64-unknown-linux-musl
#   scripts/build-se-relay.sh --native        # force a native build
#
# Environment:
#   DOCKER_IMAGE_PREFIX  default: messense/rust-musl-cross
#   RUST_MUSL_CROSS_TAG  default: latest
#   CARGO_TARGET_DIR     overrides target dir (native mode)
set -euo pipefail

cd "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
readonly repo_root="$PWD"
readonly manifest="src-tauri/Cargo.toml"
readonly package="se-relay"
readonly bin_name="se-relay"
readonly out_dir="src-tauri/resources/se-relay"
readonly image_prefix="${DOCKER_IMAGE_PREFIX:-messense/rust-musl-cross}"
readonly image_tag="${RUST_MUSL_CROSS_TAG:-}"

mode=""
targets=""

usage() {
  sed -n '2,30p' "$0" | sed -e 's/# / /' -e '/^#!\/usr\/bin\/env bash/d'
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --native) mode="native"; shift ;;
    --docker) mode="docker"; shift ;;
    --target)
      [[ $# -ge 2 ]] || { echo "error: --target requires a value" >&2; exit 2; }
      targets="$2"; shift 2 ;;
    --target=*)
      targets="${1#--target=}"; shift ;;
    --out)
      [[ $# -ge 2 ]] || { echo "error: --out requires a value" >&2; exit 2; }
      out_dir="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "error: unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

sha256_of() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  else
    shasum -a 256 "$file" | awk '{print $1}'
  fi
}

host_arch() {
  case "$(uname -m)" in
    x86_64|amd64) echo x86_64 ;;
    arm64|aarch64) echo aarch64 ;;
    *) echo "error: unsupported host arch: $(uname -m)" >&2; exit 1 ;;
  esac
}

# Map a Linux target triple to a short arch suffix and the musl-cross image arch.
arch_for_triple() {
  case "$1" in
    x86_64-unknown-linux-musl) echo x86_64 ;;
    aarch64-unknown-linux-musl) echo aarch64 ;;
    *) echo "error: unsupported target triple: $1" >&2; exit 1 ;;
  esac
}

install_artifact() {
  local src="$1" arch="$2"
  mkdir -p "$out_dir"
  local dest="$out_dir/se-relay-linux-$arch"
  install -m 0755 "$src" "$dest"
  local digest
  digest="$(sha256_of "$dest")"
  printf '%s  %s\n' "$digest" "$(basename "$dest")" > "$dest.sha256"
  echo "built $dest"
  echo "  sha256 $digest"
}

build_native() {
  echo "== native build for $(host_arch) =="
  local target_dir="${CARGO_TARGET_DIR:-$repo_root/src-tauri/target}"
  CARGO_TARGET_DIR="$target_dir" cargo build \
    --manifest-path "$manifest" \
    --release --bin "$bin_name" -p "$package"
  local src="$target_dir/release/$bin_name"
  [[ -x "$src" ]] || { echo "error: native binary not found at $src" >&2; exit 1; }
  install_artifact "$src" "$(host_arch)"
}

build_docker_triple() {
  local triple="$1" arch
  arch="$(arch_for_triple "$triple")"
  echo "== docker build: $triple ($arch) =="
  command -v docker >/dev/null 2>&1 || {
    echo "error: docker is required for --target $triple" >&2
    exit 1
  }
  local target_dir="$repo_root/src-tauri/target-musl"
  local image="$image_prefix:$arch-musl"
  if [[ -n "$image_tag" ]]; then
    image="$image-$image_tag"
  fi
  docker run --rm \
    -v "$repo_root:/work" \
    -w /work/src-tauri \
    -e CARGO_TARGET_DIR=/work/src-tauri/target-musl \
    "$image" \
    cargo build --release -p "$package" --bin "$bin_name" --target "$triple"
  local src="$target_dir/$triple/release/$bin_name"
  [[ -x "$src" ]] || { echo "error: docker binary not found at $src" >&2; exit 1; }
  install_artifact "$src" "$arch"
}

if [[ -z "$mode" ]]; then
  if [[ -n "$targets" ]]; then
    mode="docker"
  else
    mode="native"
  fi
fi

if [[ "$mode" == "native" ]]; then
  build_native
else
  case "${targets:-all}" in
    all)
      build_docker_triple x86_64-unknown-linux-musl
      build_docker_triple aarch64-unknown-linux-musl
      ;;
    *)
      build_docker_triple "$targets"
      ;;
  esac
fi

echo "done."
