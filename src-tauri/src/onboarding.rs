//! 首次运行向导完成标记（v0.10.0 第 7 批）。
//!
//! 只是应用偏好，存 SQLite `settings` 表的 `onboarding_completed` 键；
//! 前端另有 localStorage 镜像，后端不可用时兜底，避免向导反复弹出。
//! 设置页「重新运行首次向导」只重新打开向导，不改这里的值。

use rusqlite::Connection;
use tauri::State;

use crate::commands::AppState;

/// 完成标记在 settings 表的键名。
pub const SETTING_KEY: &str = "onboarding_completed";

pub fn is_completed(conn: &Connection) -> bool {
    matches!(
        crate::db::get_setting(conn, SETTING_KEY)
            .ok()
            .flatten()
            .as_deref(),
        Some("1") | Some("true")
    )
}

pub fn set_completed(conn: &Connection, completed: bool) -> Result<(), String> {
    crate::db::set_setting(conn, SETTING_KEY, if completed { "1" } else { "0" })
        .map_err(|e| format!("保存向导状态失败：{e}"))
}

#[tauri::command]
pub fn get_onboarding_completed(state: State<'_, AppState>) -> Result<bool, String> {
    let db = state
        .db
        .lock()
        .map_err(|_| "内部状态锁损坏".to_string())?;
    Ok(is_completed(&db))
}

#[tauri::command]
pub fn set_onboarding_completed(
    state: State<'_, AppState>,
    completed: bool,
) -> Result<(), String> {
    let db = state
        .db
        .lock()
        .map_err(|_| "内部状态锁损坏".to_string())?;
    set_completed(&db, completed)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_db(tag: &str) -> Connection {
        let path = std::env::temp_dir().join(format!(
            "aura-onboarding-{tag}-{}-{}.db",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        crate::db::open(&path).unwrap()
    }

    #[test]
    fn default_is_not_completed_and_round_trips() {
        let db = temp_db("roundtrip");
        assert!(!is_completed(&db));
        set_completed(&db, true).unwrap();
        assert!(is_completed(&db));
        // 重开连接仍读到完成标记（确实落盘而非内存态）
        set_completed(&db, false).unwrap();
        assert!(!is_completed(&db));
        set_completed(&db, true).unwrap();
        let key: Option<String> = db
            .query_row(
                "SELECT value FROM settings WHERE key = ?1",
                [SETTING_KEY],
                |r| r.get(0),
            )
            .ok();
        assert_eq!(key.as_deref(), Some("1"));
    }
}
