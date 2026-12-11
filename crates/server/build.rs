use std::{env, fs, path::Path};

fn main() {
    println!("cargo:rerun-if-env-changed=CARGO_FEATURE_EMBED_UI");
    let manifest_dir = env::var("CARGO_MANIFEST_DIR").expect("manifest directory");
    let manifest = Path::new(&manifest_dir);
    let dist = manifest.join("../../rust/ui/dist");
    let out = env::var("OUT_DIR").expect("build output directory");
    if env::var_os("CARGO_FEATURE_EMBED_UI").is_none() {
        fs::write(
            Path::new(&out).join("static_assets.rs"),
            "pub fn get(_path: &str) -> Option<(&'static [u8], &'static str)> { None }\n",
        )
        .expect("write empty static asset table");
        return;
    }

    let mut files = Vec::new();
    collect(&dist, &dist, &mut files);
    files.sort();
    assert!(
        files.iter().any(|(path, _)| path == "index.html"),
        "NativeShell Web output is missing; run `nsh package --target web --out rust/ui/dist` first"
    );

    let mut source = String::from(
        "pub fn get(path: &str) -> Option<(&'static [u8], &'static str)> {\n    match path {\n",
    );
    for (path, absolute) in files {
        let mime = mime_type(&path);
        source.push_str(&format!(
            "        {path:?} => Some((include_bytes!({absolute:?}), {mime:?})),\n"
        ));
    }
    source.push_str("        _ => None,\n    }\n}\n");

    fs::write(Path::new(&out).join("static_assets.rs"), source)
        .expect("write embedded asset table");
}

fn collect(root: &Path, current: &Path, files: &mut Vec<(String, String)>) {
    for entry in fs::read_dir(current).expect("read NativeShell Web output") {
        let entry = entry.expect("read NativeShell asset entry");
        let path = entry.path();
        if path.is_dir() {
            collect(root, &path, files);
        } else {
            println!("cargo:rerun-if-changed={}", path.display());
            let relative = path
                .strip_prefix(root)
                .expect("asset is inside output directory")
                .to_string_lossy()
                .replace('\\', "/");
            files.push((relative, path.to_string_lossy().into_owned()));
        }
    }
}

fn mime_type(path: &str) -> &'static str {
    match Path::new(path)
        .extension()
        .and_then(|extension| extension.to_str())
    {
        Some("html") => "text/html; charset=utf-8",
        Some("js" | "mjs") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("wasm") => "application/wasm",
        Some("json" | "webmanifest") => "application/json; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        _ => "application/octet-stream",
    }
}
