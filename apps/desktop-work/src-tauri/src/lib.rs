//! Aura Work 的最小后端。
//!
//! 目前只做三件事：建窗口、注册 Markdown 外链所需的 opener、提供平台判定。
//! 文件解析、模型调用等能力落地时再加模块——不要从 Code 版整包拷贝
//! （会顺带带进 Git / 终端 / 工具沙盒这些 Work 不需要的执行面）。

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_os::init())
        .setup(|app| {
            tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::default())
                .title("Aura Work")
                .inner_size(1100.0, 760.0)
                .min_inner_size(760.0, 520.0)
                .center()
                .decorations(false)
                .build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Aura Work");
}
