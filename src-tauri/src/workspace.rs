//! 「无工作区（临时目录）」：按时间戳在用户主目录下建临时工作区（v0.10.0）。
//!
//! 新建对话允许不选已有目录：选「无工作区（临时目录）」时在
//! `<用户主目录>/Aura/` 下按 `YYYY-MM-DD-HH-mm-ss` 建一个目录并绑成会话
//! 工作区。它就是一个普通工作区——`AccessScope::new` 仍把它当唯一根，
//! 模型的文件读写/产物落盘只能在这个目录与用户授权的白名单内，
//! 不会因为「临时」放宽任何边界。
//!
//! 目录名固定本地时间；同一秒内连续点两次加 `-2`、`-3` 后缀避免撞名。

use std::path::{Path, PathBuf};

/// 临时工作区的父目录名：`<home>/Aura`。
pub const TEMP_ROOT_NAME: &str = "Aura";

/// 把时间格式化成目录名 `YYYY-MM-DD-HH-mm-ss`。
pub fn temp_dir_stamp(now: &time::OffsetDateTime) -> String {
    format!(
        "{:04}-{:02}-{:02}-{:02}-{:02}-{:02}",
        now.year(),
        u8::from(now.month()),
        now.day(),
        now.hour(),
        now.minute(),
        now.second(),
    )
}

/// 在 `base/Aura` 下按 `now` 创建唯一临时工作区，返回新目录。
pub fn create_temp_workspace_in(
    base: &Path,
    now: &time::OffsetDateTime,
) -> Result<PathBuf, String> {
    let root = base.join(TEMP_ROOT_NAME);
    std::fs::create_dir_all(&root).map_err(|e| format!("创建临时工作区根目录失败：{e}"))?;
    let stamp = temp_dir_stamp(now);
    let mut dir = root.join(&stamp);
    let mut n = 2u32;
    while dir.exists() {
        dir = root.join(format!("{stamp}-{n}"));
        n += 1;
    }
    std::fs::create_dir(&dir).map_err(|e| format!("创建临时工作区失败：{e}"))?;
    Ok(dir)
}

/// 当前本地时间（拿不到本地偏移时退 UTC，不因为时区探测失败阻断建目录）。
pub fn now_local_or_utc() -> time::OffsetDateTime {
    time::OffsetDateTime::now_local().unwrap_or_else(|_| time::OffsetDateTime::now_utc())
}

/// 新建「无工作区（临时目录）」并返回规范化路径（正斜杠）。
///
/// 前端拿到路径后照常走 `setWorkspace`（canonicalize + 登记
/// `last_workspace` + 资产协议范围），与手动选目录完全同一链路。
#[tauri::command]
pub fn create_temp_workspace() -> Result<String, String> {
    let home = crate::commands::home_dir().ok_or_else(|| "无法确定用户主目录".to_string())?;
    let dir = create_temp_workspace_in(&home, &now_local_or_utc())?;
    Ok(crate::commands::normalize_workspace_path(&dir))
}

#[cfg(test)]
mod tests {
    use super::*;
    use time::{Date, Month, OffsetDateTime, PrimitiveDateTime, Time};

    fn temp_base(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "aura-workspace-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn fixed_time() -> OffsetDateTime {
        let date = Date::from_calendar_date(2026, Month::December, 27).unwrap();
        let clock = Time::from_hms(9, 7, 5).unwrap();
        PrimitiveDateTime::new(date, clock).assume_utc()
    }

    #[test]
    fn stamp_is_date_time_with_zero_padding() {
        let now = fixed_time();
        assert_eq!(temp_dir_stamp(&now), "2026-12-27-09-07-05");

        let date = Date::from_calendar_date(2026, Month::January, 2).unwrap();
        let clock = Time::from_hms(23, 59, 9).unwrap();
        let early = PrimitiveDateTime::new(date, clock).assume_utc();
        assert_eq!(temp_dir_stamp(&early), "2026-01-02-23-59-09");
    }

    #[test]
    fn creates_unique_dirs_under_home_aura() {
        let base = temp_base("create");
        let now = fixed_time();

        let first = create_temp_workspace_in(&base, &now).unwrap();
        assert_eq!(first.parent().unwrap(), base.join(TEMP_ROOT_NAME));
        assert_eq!(
            first.file_name().unwrap().to_string_lossy(),
            "2026-12-27-09-07-05"
        );
        assert!(first.is_dir());

        // 同一秒第二次：自动加 -2 后缀，不覆盖已有目录里的产物
        let second = create_temp_workspace_in(&base, &now).unwrap();
        assert_eq!(
            second.file_name().unwrap().to_string_lossy(),
            "2026-12-27-09-07-05-2"
        );
        assert!(second.is_dir());
        assert_ne!(first, second);

        std::fs::remove_dir_all(&base).ok();
    }

    /// 临时工作区就是普通工作区：AccessScope 只放行目录内部，父目录/兄弟目录越界照拒。
    #[test]
    fn temp_workspace_is_still_a_strict_access_scope() {
        let base = temp_base("scope");
        let ws = create_temp_workspace_in(&base, &fixed_time()).unwrap();
        // 模拟模型在临时工作区里写产物
        let artifact = ws.join("notes.md");
        std::fs::write(&artifact, "纪要").unwrap();

        let scope = crate::tools::AccessScope::new(ws.clone(), vec![]).unwrap();
        assert!(scope.allows(&artifact.canonicalize().unwrap()));

        // 越界：兄弟目录与它的上级都不能读写
        let sibling = base.join("other.md");
        std::fs::write(&sibling, "x").unwrap();
        assert!(!scope.allows(&sibling.canonicalize().unwrap()));
        assert!(!scope.allows(&base.canonicalize().unwrap()));

        std::fs::remove_dir_all(&base).ok();
    }
}
