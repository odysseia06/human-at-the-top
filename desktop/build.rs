fn main() {
    println!("cargo:rerun-if-env-changed=HATT_DESKTOP_BUILD_INPUTS");
    tauri_build::build()
}
