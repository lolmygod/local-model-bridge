// 1) 把 app.ico 编译进 exe 资源（资源管理器/任务栏显示图标）。
// 2) 面板 HTML 只认唯一真相源 E:\local-model-bridge\desktop\index.html（桥 "/" 也发同一份），
//    构建时复制到 OUT_DIR/panel.html 供 include_str! 内嵌，杜绝 src/panel.html 双份漂移。
fn main() {
    println!("cargo:rerun-if-changed=app.rc");
    println!("cargo:rerun-if-changed=app.ico");

    let manifest = std::path::PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let candidates = [
        manifest.join("../../local-model-bridge/desktop/index.html"),
        std::path::PathBuf::from(r"E:\local-model-bridge\desktop\index.html"),
        manifest.join("src/panel.html"),
    ];
    let html_src = candidates.iter().find(|p| p.is_file())
        .expect("找不到面板 HTML（期望 E:\\local-model-bridge\\desktop\\index.html）");
    let html_dst = std::path::PathBuf::from(std::env::var("OUT_DIR").unwrap()).join("panel.html");
    std::fs::copy(html_src, &html_dst).expect("复制面板 HTML 到 OUT_DIR 失败");
    println!("cargo:rerun-if-changed={}", html_src.display());

    let ok = std::process::Command::new("windres")
        .args([
            "--preprocessor=python",
            "--preprocessor-arg=_tools/rc-preprocessor.py",
            "-i",
            "app.rc",
            "-o",
            "app-res.o",
            "-O",
            "coff",
        ])
        .status()
        .map(|s| s.success())
        .unwrap_or(false);

    if ok {
        println!("cargo:rustc-link-arg=app-res.o");
    } else {
        println!("cargo:warning=图标资源编译失败（不影响运行）");
    }
}
