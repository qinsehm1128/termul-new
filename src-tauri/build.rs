use std::path::Path;
use std::process::Command;

fn main() {
    // The Vite web build output (`../dist-web/`) is embedded into BOTH the
    // standalone `se-server` binary and the desktop app (the desktop's
    // in-process shared-live server serves the embedded bundle in a release
    // install). Watch it so a web-client rebuild triggers a cargo rebuild, for
    // both build targets.
    println!("cargo:rerun-if-changed=../dist-web");

    // Declare the custom `web_embed_missing` cfg so the 2024 edition's
    // unexpected-cfg check doesn't reject the `#[cfg(web_embed_missing)]` in
    // `assets.rs`.
    println!("cargo:rustc-check-cfg=cfg(web_embed_missing)");
    println!("cargo:rustc-check-cfg=cfg(sck_missing)");

    // Build sequencing + clear missing-bundle failure:
    // `rust-embed`'s `#[allow_missing]` compiles an EMPTY embed when
    // `dist-web/` is absent — fine for dev (`cargo check`/`cargo clippy`
    // without `bun run build:web`) and CI compile-green. But a RELEASE build
    // with a missing/stale bundle would ship a self-contained binary that 404s
    // every static route — a silent deploy bug. Emit a `web_embed_missing` cfg
    // so the release path (NOT debug) hits a `compile_error!` in `assets.rs`
    // telling the operator to run `bun run build:web` first. The Vite build
    // MUST run before `cargo build --bin se-server` (rust-embed embeds at
    // build time) — CI enforces this ordering (`.github/workflows/*`).
    if !Path::new("../dist-web/index.html").exists() {
        println!("cargo:rustc-cfg=web_embed_missing");
    }

    build_sck_bridge();

    tauri_build::build()
}

/// Compiles the ScreenCaptureKit Objective-C bridge (macOS only) and links it
/// into the app. `clang` ships with the Command Line Tools that a macOS Rust
/// toolchain already needs. When it is unavailable the build stays green and
/// `#[cfg(sck_missing)]` makes `screen::sck` report the native path as
/// unavailable, so capture falls back to `xcap` exactly as before.
fn build_sck_bridge() {
    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if target_os != "macos" {
        return;
    }
    println!("cargo:rerun-if-changed=src/screen/sck_bridge.m");

    let Some(out_dir) = std::env::var_os("OUT_DIR") else {
        println!("cargo:rustc-cfg=sck_missing");
        return;
    };
    let out_dir = std::path::PathBuf::from(out_dir);
    let object = out_dir.join("sck_bridge.o");
    let archive = out_dir.join("libsck_bridge.a");
    let source = Path::new("src/screen/sck_bridge.m");

    let compiled = Command::new("clang")
        .args(["-fobjc-arc", "-fblocks", "-fmodules", "-O2", "-c"])
        .arg(source)
        .arg("-o")
        .arg(&object)
        .status();
    let compiled = matches!(compiled, Ok(status) if status.success());
    if !compiled {
        println!("cargo:warning=ScreenCaptureKit bridge unavailable; using xcap capture");
        println!("cargo:rustc-cfg=sck_missing");
        return;
    }

    // `ar` and `ranlib` also come from the Command Line Tools toolchain.
    let archived = Command::new("ar")
        .arg("crs")
        .arg(&archive)
        .arg(&object)
        .status();
    if !matches!(archived, Ok(status) if status.success()) {
        println!("cargo:warning=ScreenCaptureKit bridge archive failed; using xcap capture");
        println!("cargo:rustc-cfg=sck_missing");
        return;
    }
    let _ = Command::new("ranlib").arg(&archive).status();

    println!("cargo:rustc-link-search=native={}", out_dir.display());
    println!("cargo:rustc-link-lib=static=sck_bridge");
    // Weak link: binaries still load on macOS < 12.3 where the framework does
    // not exist; `sck_bridge.m` guards every entry point at runtime.
    println!("cargo:rustc-link-arg=-Wl,-weak_framework,ScreenCaptureKit");
    println!("cargo:rustc-link-lib=framework=Foundation");
    println!("cargo:rustc-link-lib=framework=CoreGraphics");
    println!("cargo:rustc-link-lib=framework=CoreMedia");
    println!("cargo:rustc-link-lib=framework=CoreVideo");
}
