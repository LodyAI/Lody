//! Both TLS clients need Android's application class loader before their first HTTPS request.
//! Each JNI entry uses the types of its own verifier, without reinterpreting local references.
use jni::EnvUnowned;
use jni::errors::ThrowRuntimeExAndDefault;
use jni::objects::{JClass, JObject};

// Older Android standard libraries compile File::try_lock but always return Unsupported.
// RepoEngine must hold its exclusive files.lock before opening a mobile data directory.
#[rustversion::before(1.98)]
compile_error!("The Android mobile SDK requires Rust 1.98+ for directory locking");

#[jni::jni_mangle("app.lody.android.runtime.rust.AndroidTls")]
pub fn initialize<'local>(
    mut unowned: EnvUnowned<'local>,
    _class: JClass<'local>,
    context: JObject<'local>,
) {
    unowned
        .with_env(|env| rustls_platform_verifier::android::init_with_env(env, context))
        .resolve::<ThrowRuntimeExAndDefault>();
}

// SAFETY: this symbol implements the static AndroidTls.initializeStreams(Context) JNI binding.
#[unsafe(no_mangle)]
pub extern "system" fn Java_app_lody_android_runtime_rust_AndroidTls_initializeStreams(
    mut env: jni_streams::JNIEnv<'_>,
    _class: jni_streams::objects::JClass<'_>,
    context: jni_streams::objects::JObject<'_>,
) -> jni_streams::sys::jboolean {
    streams_verifier::android::init_with_env(&mut env, context)
        .is_ok()
        .into()
}
