fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-env-changed=LODY_APP_SERVER_VERSION");
    println!("cargo:rerun-if-env-changed=LODY_VERSION");
}
