include!("src/commands/names.rs");

fn main() {
    // Every app command gets `allow-*`/`deny-*` permissions, so the capabilities name what each
    // origin may call: the bundled screen statically (capabilities/local.json), the server
    // origin at run time (src/commands/mod.rs `grant_remote`).
    let _ = (LOCAL_COMMANDS, REMOTE_COMMANDS);
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(ALL_COMMANDS)),
    )
    .expect("failed to run tauri-build");
}
