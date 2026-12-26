//! 通用安装内核（v0.10.0）：技能市场与插件市场共用的落盘安全链路。
//!
//! 两个市场下载的东西形态不同（技能是 `SKILL.md`，插件是 `plugin.json`），
//! 但**落盘安全链路一字不差**：sha256 校验 → `enclosed_name()` 解包 +
//! 总量上限 → 静态审查确认 → 临时目录解压 → 原子换目录（失败回滚）→
//! 保留用户自己加的文件。所以抽在这里，不复制两份。
//!
//! 调用方只负责「包内格式校验」（找 `SKILL.md` 还是找 `plugin.json`）。

use std::path::{Path, PathBuf};

use crate::audit::Audit;

/// 单个安装包解压后的大小上限（zip bomb 防护）。
pub const MAX_UNPACKED: u64 = 20 * 1024 * 1024;

pub fn hex(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        s.push_str(&format!("{:02x}", b));
    }
    s
}

/// 计算内容的 sha256（十六进制）。
pub fn sha256_of(bytes: &[u8]) -> String {
    use sha2::Digest;
    hex(&sha2::Sha256::digest(bytes))
}

/// 校验包哈希。清单没给哈希一律拒绝——装进来的东西必须有据可查。
/// 错误文案保持「安装包」泛称，技能与插件共用。
pub fn verify_sha256(bytes: &[u8], expected: &str) -> Result<(), String> {
    use sha2::Digest;
    let expected = expected.trim().to_ascii_lowercase();
    if expected.is_empty() {
        return Err("市场清单缺少 sha256，拒绝安装".into());
    }
    let actual = hex(&sha2::Sha256::digest(bytes));
    if actual != expected {
        return Err(format!(
            "安装包校验失败（sha256 不匹配）：期望 {expected}，实际 {actual}"
        ));
    }
    Ok(())
}

/// 解包到 `dest`。每条路径都过 `enclosed_name()`，越界条目直接整体失败。
pub fn extract_zip(bytes: &[u8], dest: &Path) -> Result<(), String> {
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes))
        .map_err(|e| format!("安装包不是有效的 zip：{e}"))?;

    // 先核总量，避免解压炸弹把磁盘写满
    let mut total: u64 = 0;
    for i in 0..archive.len() {
        let file = archive
            .by_index_raw(i)
            .map_err(|e| format!("读取安装包条目失败：{e}"))?;
        total = total.saturating_add(file.size());
    }
    if total > MAX_UNPACKED {
        return Err(format!(
            "安装包解压后过大（{} MB），已拒绝",
            total / 1024 / 1024
        ));
    }

    for i in 0..archive.len() {
        let mut file = archive
            .by_index(i)
            .map_err(|e| format!("读取安装包条目失败：{e}"))?;
        // zip slip：`../x`、绝对路径、盘符跳转都在这里被拒
        let Some(rel) = file.enclosed_name() else {
            return Err(format!("安装包包含非法路径：{}", file.name()));
        };
        let out = dest.join(&rel);
        if file.is_dir() {
            std::fs::create_dir_all(&out).map_err(|e| format!("创建目录失败：{e}"))?;
            continue;
        }
        if let Some(parent) = out.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("创建目录失败：{e}"))?;
        }
        let mut f = std::fs::File::create(&out).map_err(|e| format!("写入文件失败：{e}"))?;
        std::io::copy(&mut file, &mut f).map_err(|e| format!("写入文件失败：{e}"))?;
    }
    Ok(())
}

/// 目录下所有文件的相对路径（`/` 分隔，已排序）。不跟符号链接、跳过 `.git`。
pub fn rel_files(root: &Path) -> Vec<String> {
    let mut out = Vec::new();
    let mut stack: Vec<PathBuf> = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            let Ok(meta) = entry.metadata() else { continue };
            if meta.is_symlink() {
                continue;
            }
            if meta.is_dir() {
                if name != ".git" {
                    stack.push(path);
                }
                continue;
            }
            out.push(
                path.strip_prefix(root)
                    .unwrap_or(&path)
                    .to_string_lossy()
                    .replace('\\', "/"),
            );
        }
    }
    out.sort();
    out
}

/// 安装记录：包内自带哪些文件。
///
/// 文件名由调用方指定（技能 `.aura-install.json`、插件 `.aura-plugin.json`），
/// 避免两类包在同一个目录时互相覆盖。
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
pub struct InstallRecord {
    pub id: String,
    pub version: String,
    pub sha256: String,
    /// 包内自带文件的相对路径，用于更新时区分包内文件与用户文件
    pub files: Vec<String>,
}

pub fn read_record(dir: &Path, record_file: &str) -> Option<InstallRecord> {
    let raw = std::fs::read_to_string(dir.join(record_file)).ok()?;
    serde_json::from_str(&raw).ok()
}

pub fn write_record(dir: &Path, record_file: &str, record: &InstallRecord) -> Result<(), String> {
    let json =
        serde_json::to_string_pretty(record).map_err(|e| format!("序列化安装记录失败：{e}"))?;
    std::fs::write(dir.join(record_file), json).map_err(|e| format!("写入安装记录失败：{e}"))
}

/// 更新时应当保留的旧文件：**既不在旧包清单里、也不在新包清单里**。
///
/// - 旧包清单来自安装记录；没有记录时 `old_pkg` 为空 → 保留「新包之外
///   的一切」，宁可多留不少删。
/// - 新包同名文件一律以新包为准，所以要从保留集里剔掉。
/// - 安装记录本身永远不保留。
///
/// 故意不保留「旧包有、新包没有」的文件：那是上游删掉的过时内容。
pub fn preserved_paths(
    old_files: &[String],
    old_pkg: &[String],
    new_pkg: &[String],
    record_file: &str,
) -> Vec<String> {
    old_files
        .iter()
        .filter(|p| p.as_str() != record_file)
        .filter(|p| !old_pkg.contains(p) && !new_pkg.contains(p))
        .cloned()
        .collect()
}

/// 高危内容未经确认不得安装。返回可读的拒绝原因。
pub fn ensure_acceptable(audit_result: &Audit, accept_risky: bool) -> Result<(), String> {
    let high = audit_result.high();
    if high == 0 || accept_risky {
        return Ok(());
    }
    let mut causes: Vec<&str> = Vec::new();
    for f in audit_result.findings.iter().filter(|f| {
        matches!(f.severity, crate::audit::Severity::High)
    }) {
        if !causes.contains(&f.note) {
            causes.push(f.note);
        }
    }
    Err(format!(
        "检测到 {high} 条高危内容（{}），确认后才会安装",
        causes.join("；")
    ))
}

/// 生成带进程号与时间戳的临时/备份目录名。
///
/// 固定的 `.tmp-<id>` 在并发安装同一个包时会互相覆盖：两个请求同时
/// `remove_dir_all` 再解包，后一个把前一个正在搬的目录删掉。加上 pid 与
/// 纳秒时间戳后同一进程内连续两次调用也不会撞。
pub fn unique_work_dir(root: &Path, prefix: &str, id: &str) -> PathBuf {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    root.join(format!(".{prefix}-{id}-{}-{nanos}", std::process::id()))
}

/// 把解压好的 `new_root` 原子换入 `target`；`target` 已存在时按保留集恢复用户文件。
///
/// - 新装：`rename(new_root, target)`，失败不留半个目录。
/// - 更新：旧目录先改名到唯一 `backup`；换入失败必须把备份换回去，
///   否则等于把用户装好的东西弄丢；最后回填保留文件并删备份。
pub fn atomic_swap(
    target: &Path,
    new_root: &Path,
    backup: &Path,
    kept: &[String],
) -> Result<(), String> {
    if target.exists() {
        let _ = std::fs::remove_dir_all(backup);
        std::fs::rename(target, backup).map_err(|e| format!("备份旧版本失败：{e}"))?;
        if let Err(e) = std::fs::rename(new_root, target) {
            // 换不上去就得把旧的放回去，否则等于把用户装好的东西弄丢
            let _ = std::fs::rename(backup, target);
            return Err(format!("更新失败：{e}"));
        }
        for rel in kept {
            let to = target.join(rel);
            if let Some(parent) = to.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            // 复制失败不致命：文件留在备份里，最后一步删备份前不再重试
            let _ = std::fs::copy(backup.join(rel), &to);
        }
        let _ = std::fs::remove_dir_all(backup);
    } else {
        std::fs::rename(new_root, target).map_err(|e| format!("安装失败：{e}"))?;
    }
    Ok(())
}

/// 目录下所有文件的字节数（不含符号链接与 `.git`），给界面展示大小用。
pub fn dir_size(root: &Path) -> u64 {
    let mut total: u64 = 0;
    let mut stack: Vec<PathBuf> = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(meta) = entry.metadata() else { continue };
            if meta.is_symlink() {
                continue;
            }
            if meta.is_dir() {
                if entry.file_name() != ".git" {
                    stack.push(entry.path());
                }
            } else {
                total = total.saturating_add(meta.len());
            }
        }
    }
    total
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
        use std::io::Write;
        let mut buf = std::io::Cursor::new(Vec::new());
        {
            let mut w = zip::ZipWriter::new(&mut buf);
            let opts: zip::write::SimpleFileOptions = Default::default();
            for (name, data) in entries {
                w.start_file(*name, opts).unwrap();
                w.write_all(data).unwrap();
            }
            w.finish().unwrap();
        }
        buf.into_inner()
    }

    #[test]
    fn unique_work_dirs_do_not_collide() {
        let root = std::env::temp_dir();
        let a = unique_work_dir(&root, "tmp", "plugin-market");
        let b = unique_work_dir(&root, "tmp", "plugin-market");
        assert_ne!(a, b, "并发安装同一 id 不能共用固定临时目录");
        assert!(a.to_string_lossy().contains("plugin-market"));
    }

    #[test]
    fn atomic_swap_rolls_back_on_failure() {
        let dir = std::env::temp_dir().join(format!(
            "aura-pkg-swap-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(dir.join("target")).unwrap();
        std::fs::write(dir.join("target/old.txt"), "old").unwrap();
        // 目标目录存在但 new_root 不存在 → rename 失败，必须还原备份
        let backup = dir.join("backup");
        let err = atomic_swap(&dir.join("target"), &dir.join("missing"), &backup, &[]);
        assert!(err.is_err());
        assert!(dir.join("target/old.txt").is_file(), "失败后旧目录必须回来");
        assert!(!backup.exists());
        std::fs::remove_dir_all(&dir).ok();
    }
}
