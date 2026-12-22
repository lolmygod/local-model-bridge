// 把 app.ico 编译进 exe 资源（资源管理器/任务栏显示图标）。
// GNU 目标下 windres 默认调 gcc -E 做预处理，本机无 gcc；
// 本项目的 .rc 无宏/条件，用恒等预处理器（_tools/rc-preprocessor.py）替代即可。
fn main() {
    println!("cargo:rerun-if-changed=app.rc");
    println!("cargo:rerun-if-changed=app.ico");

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
