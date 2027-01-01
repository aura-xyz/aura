use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection};
use serde_json::Value;

pub struct SavedSession {
    pub id: String,
    pub title: String,
    pub workspace: String,
    /// 会话绑定的应用模式（v0.10.0）：`code` / `work`，旧会话默认 `code`
    pub mode: String,
    pub updated_at: i64,
    pub messages: Vec<Value>,
    pub todos: Vec<crate::agent::Todo>,
}

pub fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn json_err(e: serde_json::Error) -> rusqlite::Error {
    rusqlite::Error::ToSqlConversionFailure(Box::new(e))
}

pub fn open(path: &Path) -> Result<Connection, rusqlite::Error> {
    let conn = Connection::open(path)?;
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         CREATE TABLE IF NOT EXISTS settings (
             key TEXT PRIMARY KEY,
             value TEXT NOT NULL
         );
         CREATE TABLE IF NOT EXISTS sessions (
             id TEXT PRIMARY KEY,
             title TEXT NOT NULL,
             workspace TEXT NOT NULL,
             history_json TEXT NOT NULL DEFAULT '[]',
             model_idx INTEGER NOT NULL DEFAULT 0,
             todos_json TEXT NOT NULL DEFAULT '[]',
             mode TEXT NOT NULL DEFAULT 'code',
             updated_at INTEGER NOT NULL DEFAULT 0
         );
         -- v0.8.1 C49：agent 历史的增量存储。
         -- 此前每轮结束都要把整份 history_json 重写一遍，长会话下写放大
         -- 严重（O(n²)）。这里按 seq 逐条存，每轮只写新增的几条。
         -- 注意与 messages 表区分：messages 存的是**前端**的富文本消息
         -- （带 blocks），agent_history 存的是**模型**看到的 role/content。
         CREATE TABLE IF NOT EXISTS agent_history (
             session_id TEXT NOT NULL,
             seq        INTEGER NOT NULL,
             payload    TEXT NOT NULL,
             PRIMARY KEY (session_id, seq)
         );
         CREATE TABLE IF NOT EXISTS messages (
             session_id TEXT NOT NULL,
             seq INTEGER NOT NULL,
             payload TEXT NOT NULL,
             PRIMARY KEY (session_id, seq)
         );
         -- v0.6.1：技能的启用状态覆盖。技能实体永远在磁盘（SKILL.md），
         -- 库里只记「用户改过什么」，所以没有行的技能 = 默认启用。
         CREATE TABLE IF NOT EXISTS skills (
             name TEXT PRIMARY KEY,
             path TEXT NOT NULL,
             source TEXT NOT NULL,
             enabled INTEGER NOT NULL DEFAULT 1
         );
         -- v0.6.3：市场自定义源。官方源写死在代码里（不可删），这里只存
         -- 用户添加的 GitHub 仓库；url 已归一化为 raw 基址。
         CREATE TABLE IF NOT EXISTS skill_sources (
             url TEXT PRIMARY KEY,
             name TEXT NOT NULL
         );
         -- v0.10.0：插件系统。插件实体在磁盘（plugins/{market,local}/<id> 或
         -- 本地开发目录），库里只存元信息与启停状态——与技能表分开，避免
         -- 技能扫描/启停逻辑把插件混进去。
         CREATE TABLE IF NOT EXISTS plugins (
             id TEXT PRIMARY KEY,
             name TEXT NOT NULL,
             version TEXT NOT NULL,
             path TEXT NOT NULL,
             source TEXT NOT NULL,
             enabled INTEGER NOT NULL DEFAULT 1,
             installed_at INTEGER NOT NULL DEFAULT 0,
             updated_at INTEGER NOT NULL DEFAULT 0
         );
         -- 插件自定义源（与 skill_sources 独立管理）。官方源写死在代码里，
         -- 永远排第一且不可删；这里只存用户添加的 GitHub 仓库 raw 基址。
         CREATE TABLE IF NOT EXISTS plugin_sources (
             url TEXT PRIMARY KEY,
             name TEXT NOT NULL
         );
         -- v0.6.2：操作时间线。记录模型在一次会话里的全部操作。
         -- session_id 实现「对话级隔离」：查某会话只取它的行。
         CREATE TABLE IF NOT EXISTS timeline (
             session_id  TEXT NOT NULL,
             seq         INTEGER NOT NULL,
             ts_ms       INTEGER NOT NULL,
             turn        INTEGER NOT NULL DEFAULT 0,
             kind        TEXT NOT NULL,
             title       TEXT NOT NULL,
             detail      TEXT,
             ok          INTEGER NOT NULL DEFAULT 1,
             duration_ms INTEGER,
             PRIMARY KEY (session_id, seq)
         );
         -- v0.6.2：路径白名单。授权给模型访问的额外目录。
         -- path 是归一化后的绝对路径（正斜杠），builtin=1 是内置默认项
         -- （skills/local，不可删）。判定逻辑在 paths.rs，不在库里。
         -- v0.8.0：安全事件。拦截、审批、越权与高风险安装都记一条。
         -- 与 timeline 分开：时间线是「模型做了什么」给用户看的，
         -- 安全事件是「什么被挡住了」给排查与审计用的，生命周期不同。
         CREATE TABLE IF NOT EXISTS security_events (
             id         INTEGER PRIMARY KEY AUTOINCREMENT,
             ts_ms      INTEGER NOT NULL,
             session_id TEXT NOT NULL DEFAULT '',
             kind       TEXT NOT NULL,
             subject    TEXT NOT NULL DEFAULT '',
             reason     TEXT NOT NULL DEFAULT '',
             rule_id    TEXT NOT NULL DEFAULT ''
         );
         CREATE INDEX IF NOT EXISTS idx_security_events_ts ON security_events(ts_ms DESC);
         CREATE TABLE IF NOT EXISTS path_allowlist (
             path TEXT PRIMARY KEY,
             label TEXT NOT NULL,
             builtin INTEGER NOT NULL DEFAULT 0,
             added_at INTEGER NOT NULL DEFAULT 0
         );
         CREATE TABLE IF NOT EXISTS mcp_servers (
             id              INTEGER PRIMARY KEY AUTOINCREMENT,
             name            TEXT NOT NULL UNIQUE,
             command         TEXT NOT NULL,
             args_json       TEXT NOT NULL DEFAULT '[]',
             env_encrypted   TEXT NOT NULL DEFAULT '',
             enabled         INTEGER NOT NULL DEFAULT 1,
             workspaces_json TEXT,
             -- v0.8.1 M2-08：信任分级与连接策略。默认值刻意保持一期行为
             -- （strict / 不自动重连 / 串行 / 50 工具上限）。
             trust_level     TEXT NOT NULL DEFAULT 'strict',
             auto_reconnect  INTEGER NOT NULL DEFAULT 0,
             tool_limit      INTEGER NOT NULL DEFAULT 50,
             concurrent      INTEGER NOT NULL DEFAULT 0,
             -- v0.8.2 M3-02：远程服务器。四列全带默认值，空 server_url = stdio，
             -- 老库补列后既有配置行为完全不变。
             server_url            TEXT NOT NULL DEFAULT '',
             auth_mode             TEXT NOT NULL DEFAULT 'none',
             oauth_client_id       TEXT NOT NULL DEFAULT '',
             oauth_token_encrypted TEXT NOT NULL DEFAULT '',
             created_at      INTEGER NOT NULL DEFAULT 0,
             updated_at      INTEGER NOT NULL DEFAULT 0
         );",
    )?;
    migrate(&conn)?;
    Ok(conn)
}

/// 迁移历史脏数据：早期 set_workspace 曾写入带 //?/ 扩展前缀的键，
/// 与普通路径并存导致侧边栏出现重复的 src-tauri 分组。
/// 同时补齐 v0.4.0 新增的 `todos_json` 列。
pub(crate) fn migrate(conn: &Connection) -> Result<(), rusqlite::Error> {
    conn.execute(
        "UPDATE sessions SET workspace = replace(workspace, '//?/', '')
         WHERE workspace LIKE '//?/%'",
        [],
    )?;

    // CREATE TABLE IF NOT EXISTS 不会给已存在的表补列，老库必须单独 ALTER。
    // 用 pragma_table_info 判断而非「执行后再看报错」，因为 SQLite 不支持
    // IF NOT EXISTS 形式的 ADD COLUMN，重复执行会直接失败。
    let has_todos = conn
        .prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'todos_json'")?
        .query([])?
        .next()?
        .is_some();
    if !has_todos {
        conn.execute(
            "ALTER TABLE sessions ADD COLUMN todos_json TEXT NOT NULL DEFAULT '[]'",
            [],
        )?;
    }

    // v0.10.0：会话级应用模式隔离。旧库补 mode 列（旧会话默认 code），
    // 并把历史脏值归一；迁移可重复执行。
    let has_mode = conn
        .prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'mode'")?
        .query([])?
        .next()?
        .is_some();
    if !has_mode {
        conn.execute(
            "ALTER TABLE sessions ADD COLUMN mode TEXT NOT NULL DEFAULT 'code'",
            [],
        )?;
    }
    conn.execute(
        "UPDATE sessions SET mode = 'code' WHERE mode NOT IN ('code', 'work')",
        [],
    )?;

    // v0.8.1 M2-08：老库的 mcp_servers 需要补四列。以 tool_limit 为哨兵，
    // 四列总是一起添加；SQLite 的 ADD COLUMN 不支持 IF NOT EXISTS，所以
    // 必须先查 pragma，否则重复启动会直接失败。
    let has_policy = conn
        .prepare("SELECT 1 FROM pragma_table_info('mcp_servers') WHERE name = 'tool_limit'")?
        .query([])?
        .next()?
        .is_some();
    if !has_policy {
        conn.execute_batch(
            "ALTER TABLE mcp_servers ADD COLUMN trust_level TEXT NOT NULL DEFAULT 'strict';
             ALTER TABLE mcp_servers ADD COLUMN auto_reconnect INTEGER NOT NULL DEFAULT 0;
             ALTER TABLE mcp_servers ADD COLUMN tool_limit INTEGER NOT NULL DEFAULT 50;
             ALTER TABLE mcp_servers ADD COLUMN concurrent INTEGER NOT NULL DEFAULT 0;",
        )?;
    }

    // v0.8.2 M3-02：远程服务器配置四列。以 server_url 为哨兵，四列一起加。
    let has_remote = conn
        .prepare("SELECT 1 FROM pragma_table_info('mcp_servers') WHERE name = 'server_url'")?
        .query([])?
        .next()?
        .is_some();
    if !has_remote {
        conn.execute_batch(
            "ALTER TABLE mcp_servers ADD COLUMN server_url TEXT NOT NULL DEFAULT '';
             ALTER TABLE mcp_servers ADD COLUMN auth_mode TEXT NOT NULL DEFAULT 'none';
             ALTER TABLE mcp_servers ADD COLUMN oauth_client_id TEXT NOT NULL DEFAULT '';
             ALTER TABLE mcp_servers ADD COLUMN oauth_token_encrypted TEXT NOT NULL DEFAULT '';",
        )?;
    }
    Ok(())
}

pub fn get_setting(conn: &Connection, key: &str) -> Result<Option<String>, rusqlite::Error> {
    let mut stmt = conn.prepare_cached("SELECT value FROM settings WHERE key = ?1")?;
    let mut rows = stmt.query(params![key])?;
    match rows.next()? {
        Some(row) => Ok(row.get(0)?),
        None => Ok(None),
    }
}

pub fn set_setting(conn: &Connection, key: &str, value: &str) -> Result<(), rusqlite::Error> {
    conn.execute(
        "INSERT INTO settings (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, value],
    )?;
    Ok(())
}

/// 删除一个设置键（插件卸载清理用；不存在时也视为成功）。
pub fn delete_setting(conn: &Connection, key: &str) -> Result<(), rusqlite::Error> {
    conn.execute("DELETE FROM settings WHERE key = ?1", params![key])?;
    Ok(())
}

/// 技能的持久化状态。`path` / `source` 是快照（便于排障与审计），
/// 运行时一律以磁盘扫描结果为准——技能被用户手动挪走后，行里的路径就是旧值。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SkillRow {
    pub name: String,
    pub path: String,
    pub source: String,
    pub enabled: bool,
}

pub fn load_skill_rows(conn: &Connection) -> Result<Vec<SkillRow>, rusqlite::Error> {
    let mut stmt = conn.prepare_cached("SELECT name, path, source, enabled FROM skills")?;
    let rows = stmt.query_map([], |r| {
        Ok(SkillRow {
            name: r.get(0)?,
            path: r.get(1)?,
            source: r.get(2)?,
            // SQLite 没有 bool：0 = 禁用，其余（含历史脏值）= 启用
            enabled: r.get::<_, i64>(3)? != 0,
        })
    })?;
    rows.collect()
}

/// 写入启用状态。按 name 覆盖（同一技能名四个来源共用一份状态）。
pub fn set_skill_enabled(
    conn: &Connection,
    name: &str,
    path: &str,
    source: &str,
    enabled: bool,
) -> Result<(), rusqlite::Error> {
    conn.execute(
        "INSERT INTO skills (name, path, source, enabled) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(name) DO UPDATE SET
             path = excluded.path,
             source = excluded.source,
             enabled = excluded.enabled",
        params![name, path, source, enabled as i64],
    )?;
    Ok(())
}

pub fn remove_skill_row(conn: &Connection, name: &str) -> Result<(), rusqlite::Error> {
    conn.execute("DELETE FROM skills WHERE name = ?1", params![name])?;
    Ok(())
}

/// 被禁用的技能名。runner 每轮开头读一次，用于把技能挡在 L1 索引之外。
pub fn disabled_skill_names(conn: &Connection) -> Result<Vec<String>, rusqlite::Error> {
    let mut stmt = conn.prepare_cached("SELECT name FROM skills WHERE enabled = 0")?;
    let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
    rows.collect()
}

/// 用户添加的市场源。官方源不在表里（写死在代码里，不可删）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceRow {
    pub name: String,
    pub url: String,
}

pub fn load_skill_sources(conn: &Connection) -> Result<Vec<SourceRow>, rusqlite::Error> {
    let mut stmt = conn.prepare_cached("SELECT name, url FROM skill_sources ORDER BY name")?;
    let rows = stmt.query_map([], |r| {
        Ok(SourceRow {
            name: r.get(0)?,
            url: r.get(1)?,
        })
    })?;
    rows.collect()
}

/// 添加源。同 url 重复添加只更新名字（用户改了个称呼不该报错）。
pub fn add_skill_source(conn: &Connection, url: &str, name: &str) -> Result<(), rusqlite::Error> {
    conn.execute(
        "INSERT INTO skill_sources (url, name) VALUES (?1, ?2)
         ON CONFLICT(url) DO UPDATE SET name = excluded.name",
        params![url, name],
    )?;
    Ok(())
}

pub fn remove_skill_source(conn: &Connection, url: &str) -> Result<(), rusqlite::Error> {
    conn.execute("DELETE FROM skill_sources WHERE url = ?1", params![url])?;
    Ok(())
}

// ── 插件（v0.10.0）────────────────────────────────────────────

/// 插件元信息行。`path` / `source` 是安装落盘时的快照，供运行时重新读
/// 磁盘上的 `plugin.json` 校验；`enabled` 是用户显式开关（安装即启用）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PluginRow {
    pub id: String,
    pub name: String,
    pub version: String,
    pub path: String,
    pub source: String,
    pub enabled: bool,
    pub installed_at: i64,
    pub updated_at: i64,
}

pub fn load_plugin_rows(conn: &Connection) -> Result<Vec<PluginRow>, rusqlite::Error> {
    let mut stmt = conn.prepare_cached(
        "SELECT id, name, version, path, source, enabled, installed_at, updated_at
         FROM plugins ORDER BY installed_at, id",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok(PluginRow {
            id: r.get(0)?,
            name: r.get(1)?,
            version: r.get(2)?,
            path: r.get(3)?,
            source: r.get(4)?,
            enabled: r.get::<_, i64>(5)? != 0,
            installed_at: r.get(6)?,
            updated_at: r.get(7)?,
        })
    })?;
    rows.collect()
}

pub fn load_plugin_row(conn: &Connection, id: &str) -> Result<Option<PluginRow>, rusqlite::Error> {
    let mut stmt = conn.prepare_cached(
        "SELECT id, name, version, path, source, enabled, installed_at, updated_at
         FROM plugins WHERE id = ?1",
    )?;
    let mut rows = stmt.query(params![id])?;
    match rows.next()? {
        Some(r) => Ok(Some(PluginRow {
            id: r.get(0)?,
            name: r.get(1)?,
            version: r.get(2)?,
            path: r.get(3)?,
            source: r.get(4)?,
            enabled: r.get::<_, i64>(5)? != 0,
            installed_at: r.get(6)?,
            updated_at: r.get(7)?,
        })),
        None => Ok(None),
    }
}

/// 写入/覆盖插件行。重装保留原始 `installed_at`。
pub fn upsert_plugin_row(
    conn: &Connection,
    id: &str,
    name: &str,
    version: &str,
    path: &str,
    source: &str,
    enabled: bool,
) -> Result<(), rusqlite::Error> {
    let now = now();
    conn.execute(
        "INSERT INTO plugins (id, name, version, path, source, enabled, installed_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)
         ON CONFLICT(id) DO UPDATE SET
             name = excluded.name,
             version = excluded.version,
             path = excluded.path,
             source = excluded.source,
             enabled = excluded.enabled,
             updated_at = excluded.updated_at",
        params![id, name, version, path, source, enabled as i64, now],
    )?;
    Ok(())
}

/// 只改启停状态。插件不存在返回 `false`（不凭空插行）。
pub fn set_plugin_enabled_row(
    conn: &Connection,
    id: &str,
    enabled: bool,
) -> Result<bool, rusqlite::Error> {
    let n = conn.execute(
        "UPDATE plugins SET enabled = ?2, updated_at = ?3 WHERE id = ?1",
        params![id, enabled as i64, now()],
    )?;
    Ok(n > 0)
}

pub fn remove_plugin_row(conn: &Connection, id: &str) -> Result<(), rusqlite::Error> {
    conn.execute("DELETE FROM plugins WHERE id = ?1", params![id])?;
    Ok(())
}

pub fn load_plugin_sources(conn: &Connection) -> Result<Vec<SourceRow>, rusqlite::Error> {
    let mut stmt = conn.prepare_cached("SELECT name, url FROM plugin_sources ORDER BY name")?;
    let rows = stmt.query_map([], |r| {
        Ok(SourceRow {
            name: r.get(0)?,
            url: r.get(1)?,
        })
    })?;
    rows.collect()
}

pub fn add_plugin_source(conn: &Connection, url: &str, name: &str) -> Result<(), rusqlite::Error> {
    conn.execute(
        "INSERT INTO plugin_sources (url, name) VALUES (?1, ?2)
         ON CONFLICT(url) DO UPDATE SET name = excluded.name",
        params![url, name],
    )?;
    Ok(())
}

pub fn remove_plugin_source(conn: &Connection, url: &str) -> Result<(), rusqlite::Error> {
    conn.execute("DELETE FROM plugin_sources WHERE url = ?1", params![url])?;
    Ok(())
}

/// 一条路径白名单。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AllowlistRow {
    /// 归一化后的绝对路径（正斜杠）
    pub path: String,
    /// 展示名
    pub label: String,
    /// 内置默认项（不可删）
    pub builtin: bool,
}

pub fn load_allowlist(conn: &Connection) -> Result<Vec<AllowlistRow>, rusqlite::Error> {
    let mut stmt = conn.prepare_cached(
        "SELECT path, label, builtin FROM path_allowlist ORDER BY builtin DESC, added_at, path",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok(AllowlistRow {
            path: r.get(0)?,
            label: r.get(1)?,
            builtin: r.get::<_, i64>(2)? != 0,
        })
    })?;
    rows.collect()
}

/// 添加白名单项。同路径重复添加只更新展示名。
pub fn add_allowlist(
    conn: &Connection,
    path: &str,
    label: &str,
    builtin: bool,
) -> Result<(), rusqlite::Error> {
    conn.execute(
        "INSERT INTO path_allowlist (path, label, builtin, added_at)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(path) DO UPDATE SET label = excluded.label",
        params![path, label, builtin as i64, now()],
    )?;
    Ok(())
}

/// 写入一条时间线记录。
///
/// 同 seq 覆盖（重试写入不会产生重复行）。
/// 一条安全事件。字段刻意保持扁平：导出 CSV 时不需要嵌套。
#[derive(Debug, Clone, serde::Serialize)]
pub struct SecurityEvent {
    pub id: i64,
    pub ts_ms: i64,
    pub session_id: String,
    /// blocked_command / path_denied / mode_denied / approval_denied /
    /// approval_allowed / risky_install / mcp_call / mcp_trust_change /
    /// mcp_resource / mcp_prompt / warned_command / mcp_injection
    pub kind: String,
    /// 被拦的对象：命令原文、路径、工具名
    pub subject: String,
    pub reason: String,
    /// 命中的规则 id，没有规则时为更细的来源标签
    pub rule_id: String,
}

/// 写一条安全事件。调用方包一层 [`crate::security::log_event`] 做静默降级。
pub fn add_security_event(
    conn: &Connection,
    ts_ms: i64,
    session_id: &str,
    kind: &str,
    subject: &str,
    reason: &str,
    rule_id: &str,
) -> Result<(), rusqlite::Error> {
    conn.execute(
        "INSERT INTO security_events (ts_ms, session_id, kind, subject, reason, rule_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![ts_ms, session_id, kind, subject, reason, rule_id],
    )?;
    Ok(())
}

/// 最近的安全事件，倒序。`limit` 由调用方给（设置页取 100）。
pub fn list_security_events(
    conn: &Connection,
    limit: usize,
) -> Result<Vec<SecurityEvent>, rusqlite::Error> {
    let mut stmt = conn.prepare(
        "SELECT id, ts_ms, session_id, kind, subject, reason, rule_id
         FROM security_events ORDER BY ts_ms DESC, id DESC LIMIT ?1",
    )?;
    let rows = stmt.query_map(params![limit as i64], |row| {
        Ok(SecurityEvent {
            id: row.get(0)?,
            ts_ms: row.get(1)?,
            session_id: row.get(2)?,
            kind: row.get(3)?,
            subject: row.get(4)?,
            reason: row.get(5)?,
            rule_id: row.get(6)?,
        })
    })?;
    rows.collect()
}

pub fn add_timeline_entry(conn: &Connection, e: &crate::timeline::TimelineEntry) -> Result<(), rusqlite::Error> {
    conn.execute(
        "INSERT INTO timeline (session_id, seq, ts_ms, turn, kind, title, detail, ok, duration_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT(session_id, seq) DO UPDATE SET
             ts_ms = excluded.ts_ms,
             turn = excluded.turn,
             kind = excluded.kind,
             title = excluded.title,
             detail = excluded.detail,
             ok = excluded.ok,
             duration_ms = excluded.duration_ms",
        params![
            e.session_id,
            e.seq,
            e.ts_ms,
            e.turn,
            kind_str(e.kind),
            e.title,
            e.detail,
            e.ok as i64,
            e.duration_ms,
        ],
    )?;
    Ok(())
}

/// 类型与字符串互转（库里存字符串，代码里用枚举）。
fn kind_str(k: crate::timeline::EntryKind) -> &'static str {
    match k {
        crate::timeline::EntryKind::User => "user",
        crate::timeline::EntryKind::Assistant => "assistant",
        crate::timeline::EntryKind::Tool => "tool",
        crate::timeline::EntryKind::Denied => "denied",
        crate::timeline::EntryKind::Context => "context",
        crate::timeline::EntryKind::Todo => "todo",
        crate::timeline::EntryKind::Error => "error",
        crate::timeline::EntryKind::Notice => "notice",
    }
}

/// 字符串 → 类型。认不出来的当作提示（不丢数据）。
fn kind_from(s: &str) -> crate::timeline::EntryKind {
    use crate::timeline::EntryKind::*;
    match s {
        "user" => User,
        "assistant" => Assistant,
        "tool" => Tool,
        "denied" => Denied,
        "context" => Context,
        "todo" => Todo,
        "error" => Error,
        _ => Notice,
    }
}

/// 读某会话的全部时间线记录，按 seq 升序。
pub fn load_timeline(
    conn: &Connection,
    session_id: &str,
) -> Result<Vec<crate::timeline::TimelineEntry>, rusqlite::Error> {
    let mut stmt = conn.prepare_cached(
        "SELECT session_id, seq, ts_ms, turn, kind, title, detail, ok, duration_ms
         FROM timeline WHERE session_id = ?1 ORDER BY seq",
    )?;
    let rows = stmt.query_map(params![session_id], |r| {
        Ok(crate::timeline::TimelineEntry {
            session_id: r.get(0)?,
            seq: r.get(1)?,
            ts_ms: r.get(2)?,
            turn: r.get(3)?,
            kind: kind_from(&r.get::<_, String>(4)?),
            title: r.get(5)?,
            detail: r.get(6)?,
            ok: r.get::<_, i64>(7)? != 0,
            duration_ms: r.get(8)?,
        })
    })?;
    rows.collect()
}

/// 删掉某会话的时间线（会话被删除时一起清掉）。
pub fn delete_timeline(conn: &Connection, session_id: &str) -> Result<(), rusqlite::Error> {
    conn.execute("DELETE FROM timeline WHERE session_id = ?1", params![session_id])?;
    Ok(())
}

/// 删除白名单项。内置项不可删——返回 false 表示没删。
pub fn remove_allowlist(conn: &Connection, path: &str) -> Result<bool, rusqlite::Error> {
    let n = conn.execute(
        "DELETE FROM path_allowlist WHERE path = ?1 AND builtin = 0",
        params![path],
    )?;
    Ok(n > 0)
}

/// 保存会话（兼容旧调用：未指定模式时按 `code` 落库）。
pub fn save_session(
    conn: &Connection,
    id: &str,
    title: &str,
    workspace: &str,
    messages: &[Value],
) -> Result<(), rusqlite::Error> {
    save_session_with_mode(conn, id, title, workspace, "code", messages)
}

/// 保存会话并持久化所属应用模式（v0.10.0）。
pub fn save_session_with_mode(
    conn: &Connection,
    id: &str,
    title: &str,
    workspace: &str,
    mode: &str,
    messages: &[Value],
) -> Result<(), rusqlite::Error> {
    let mode = crate::agent::mode::AppMode::parse(mode).as_str();
    conn.execute(
        "INSERT INTO sessions (id, title, workspace, mode, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(id) DO UPDATE SET
             title = excluded.title,
             workspace = excluded.workspace,
             mode = excluded.mode,
             updated_at = excluded.updated_at",
        params![id, title, workspace, mode, now()],
    )?;
    conn.execute("DELETE FROM messages WHERE session_id = ?1", params![id])?;
    let mut stmt =
        conn.prepare_cached("INSERT INTO messages (session_id, seq, payload) VALUES (?1, ?2, ?3)")?;
    for (i, m) in messages.iter().enumerate() {
        stmt.execute(params![id, i as i64, m.to_string()])?;
    }
    Ok(())
}

/// 仅更新 agent 历史，绝不插入会话行。
///
/// 历史行由前端 `save_session` 负责创建（携带真实 title/workspace）；
/// 这里若用 INSERT OR IGNORE 会写入 `title=''`、`workspace=''` 的脏行，
/// 导致下次启动侧边栏多出��空白工作区分组。
pub fn save_history(
    conn: &Connection,
    id: &str,
    history: &[Value],
    model_idx: usize,
) -> Result<(), rusqlite::Error> {
    let json = serde_json::to_string(history).map_err(json_err)?;
    conn.execute(
        "UPDATE sessions SET history_json = ?2, model_idx = ?3 WHERE id = ?1",
        params![id, json, model_idx as i64],
    )?;
    Ok(())
}

/// 读取会话历史。
///
/// **优先读 `messages` 表**（v0.8.1 C49 之后它是权威来源，增量落库写的就是它），
/// 表里没有行时回退 `history_json`——那是 v0.6.0 之前的旧库与老数据。
/// 库里已有的 agent 历史条数（增量落库算差值用）。
pub fn count_agent_history(conn: &Connection, session_id: &str) -> Result<usize, rusqlite::Error> {
    let mut stmt =
        conn.prepare_cached("SELECT COUNT(*) FROM agent_history WHERE session_id = ?1")?;
    let mut rows = stmt.query(params![session_id])?;
    let n: i64 = match rows.next()? {
        Some(row) => row.get(0)?,
        None => 0,
    };
    Ok(n as usize)
}

/// **增量**追加消息：只写 `from_seq` 之后的新条目。
///
/// v0.8.1 C49：此前每轮结束都要把整份历史重写一遍（前端 `save_session`
/// 会 DELETE 再全量 INSERT），长会话下这是 O(n²) 的写放大——100 轮对话
/// 要重写 100 次全量。改成只写新增的几条后，单轮成本与对话长度无关。
///
/// 返回实际写入的条数。
pub fn append_history(
    conn: &Connection,
    session_id: &str,
    from_seq: usize,
    entries: &[Value],
) -> Result<usize, rusqlite::Error> {
    if entries.is_empty() {
        return Ok(0);
    }
    let mut stmt = conn.prepare_cached(
        "INSERT INTO agent_history (session_id, seq, payload) VALUES (?1, ?2, ?3)
         ON CONFLICT(session_id, seq) DO UPDATE SET payload = excluded.payload",
    )?;
    for (i, m) in entries.iter().enumerate() {
        stmt.execute(params![session_id, (from_seq + i) as i64, m.to_string()])?;
    }
    Ok(entries.len())
}

/// 覆盖第 `seq` 条消息。
///
/// 用于「最后一条被流式改写」的场景：那一行的 seq 已经在库里，
/// 增量追加只会追加新行，改不到旧行。
pub fn replace_last(
    conn: &Connection,
    session_id: &str,
    seq: usize,
    entry: &Value,
) -> Result<(), rusqlite::Error> {
    conn.execute(
        "INSERT INTO agent_history (session_id, seq, payload) VALUES (?1, ?2, ?3)
         ON CONFLICT(session_id, seq) DO UPDATE SET payload = excluded.payload",
        params![session_id, seq as i64, entry.to_string()],
    )?;
    Ok(())
}

/// 只保留前 `keep` 条（截断历史后同步表）。
pub fn truncate_agent_history(
    conn: &Connection,
    session_id: &str,
    keep: usize,
) -> Result<(), rusqlite::Error> {
    conn.execute(
        "DELETE FROM agent_history WHERE session_id = ?1 AND seq >= ?2",
        params![session_id, keep as i64],
    )?;
    Ok(())
}

/// 只更新会话的模型下标（与消息无关，增量落库时单独写）。
pub fn set_model_index(
    conn: &Connection,
    id: &str,
    model_idx: usize,
) -> Result<(), rusqlite::Error> {
    conn.execute(
        "UPDATE sessions SET model_idx = ?2 WHERE id = ?1",
        params![id, model_idx as i64],
    )?;
    Ok(())
}

pub fn load_history(
    conn: &Connection,
    id: &str,
) -> Result<Option<(Vec<Value>, usize)>, rusqlite::Error> {
    let stored = load_agent_history(conn, id)?;
    if !stored.is_empty() {
        let mut stmt =
            conn.prepare_cached("SELECT model_idx FROM sessions WHERE id = ?1")?;
        let mut rows = stmt.query(params![id])?;
        let model_idx = match rows.next()? {
            Some(row) => row.get::<_, i64>(0)? as usize,
            None => 0,
        };
        return Ok(Some((stored, model_idx)));
    }
    let mut stmt =
        conn.prepare_cached("SELECT history_json, model_idx FROM sessions WHERE id = ?1")?;
    let mut rows = stmt.query(params![id])?;
    match rows.next()? {
        Some(row) => {
            let json: String = row.get(0)?;
            let idx: i64 = row.get(1)?;
            let history = serde_json::from_str(&json).map_err(json_err)?;
            Ok(Some((history, idx as usize)))
        }
        None => Ok(None),
    }
}

/// 覆盖保存任务清单，绝不插入会话行。
///
/// 与 [`save_history`] 同理：会话行由前端 `save_session` 创建，此处若 INSERT
/// 会写出 `title=''` 的脏行，让侧边栏多出空白工作区分组。
pub fn save_todos(
    conn: &Connection,
    id: &str,
    todos: &[crate::agent::Todo],
) -> Result<(), rusqlite::Error> {
    let json = serde_json::to_string(todos).map_err(json_err)?;
    conn.execute(
        "UPDATE sessions SET todos_json = ?2 WHERE id = ?1",
        params![id, json],
    )?;
    Ok(())
}

/// 读取任务清单。会话不存在或内容损坏时返回空清单而非报错——
/// 清单是增强信息，不该让整个会话加载失败。
pub fn load_todos(
    conn: &Connection,
    id: &str,
) -> Result<Vec<crate::agent::Todo>, rusqlite::Error> {
    let mut stmt = conn.prepare_cached("SELECT todos_json FROM sessions WHERE id = ?1")?;
    let mut rows = stmt.query(params![id])?;
    let Some(row) = rows.next()? else {
        return Ok(Vec::new());
    };
    let json: String = row.get(0)?;
    Ok(serde_json::from_str(&json).unwrap_or_default())
}

/// 取单个会话的工作区（`load_sessions` 的单项版本）。
///
/// `send_message` 用它决定工具的执行目录。**不能改用 `AppState.workspace`**
/// 那个全局单值：那是「当前聚焦哪个」的 UI 状态，一旦与实际发送的会话
/// 不一致，模型就会在错误的目录里读写文件（Build 模式的沙盒边界正是它）。
///
/// 内存新建、尚未落库的会话查不到（`save_session` 只在首次发消息时才写），
/// 返回 `None` 由调用方回落全局值。
pub fn load_session_workspace(
    conn: &Connection,
    id: &str,
) -> Result<Option<String>, rusqlite::Error> {
    let mut stmt = conn.prepare_cached("SELECT workspace FROM sessions WHERE id = ?1")?;
    let mut rows = stmt.query(params![id])?;
    let Some(row) = rows.next()? else {
        return Ok(None);
    };
    Ok(Some(row.get(0)?))
}

/// 读取 agent 历史（模型看到的 role/content）。
fn load_agent_history(
    conn: &Connection,
    session_id: &str,
) -> Result<Vec<Value>, rusqlite::Error> {
    let mut stmt = conn.prepare_cached(
        "SELECT payload FROM agent_history WHERE session_id = ?1 ORDER BY seq",
    )?;
    let rows = stmt.query_map(params![session_id], |row| row.get::<_, String>(0))?;
    let mut out = Vec::new();
    for payload in rows {
        out.push(serde_json::from_str(&payload?).map_err(json_err)?);
    }
    Ok(out)
}

fn load_messages(conn: &Connection, session_id: &str) -> Result<Vec<Value>, rusqlite::Error> {
    let mut stmt =
        conn.prepare_cached("SELECT payload FROM messages WHERE session_id = ?1 ORDER BY seq")?;
    let rows = stmt.query_map(params![session_id], |row| row.get::<_, String>(0))?;
    let mut out = Vec::new();
    for payload in rows {
        out.push(serde_json::from_str(&payload?).map_err(json_err)?);
    }
    Ok(out)
}

/// 历史会话去重后的工作区列表（空工作区除外）。
///
/// C53 用来把已授权的工作区目录注册进 Tauri asset protocol 范围，
/// 让前端能直接预览其中的图片。只取 `workspace` 一列、不加载消息，
/// 启动期调用也轻量。
pub fn list_workspaces(conn: &Connection) -> Result<Vec<String>, rusqlite::Error> {
    let mut stmt = conn.prepare_cached(
        "SELECT DISTINCT workspace FROM sessions WHERE workspace != ''",
    )?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

pub fn load_sessions(conn: &Connection) -> Result<Vec<SavedSession>, rusqlite::Error> {
    let mut stmt = conn.prepare_cached(
        "SELECT id, title, workspace, mode, updated_at FROM sessions ORDER BY updated_at DESC",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, i64>(4)?,
        ))
    })?;
    let mut out = Vec::new();
    for row in rows {
        let (id, title, workspace, mode, updated_at) = row?;
        let messages = load_messages(conn, &id)?;
        let todos = load_todos(conn, &id)?;
        out.push(SavedSession {
            id,
            title,
            workspace,
            mode: crate::agent::mode::AppMode::parse(&mode).as_str().to_string(),
            updated_at,
            messages,
            todos,
        });
    }
    Ok(out)
}

/// 读取会话绑定的应用模式（v0.10.0）。会话尚未落库时返回 `None`，
/// 由调用方回落到当前全局模式。
pub fn load_session_app_mode(
    conn: &Connection,
    id: &str,
) -> Result<Option<crate::agent::mode::AppMode>, rusqlite::Error> {
    let mut stmt = conn.prepare_cached("SELECT mode FROM sessions WHERE id = ?1")?;
    let mut rows = stmt.query(params![id])?;
    let Some(row) = rows.next()? else {
        return Ok(None);
    };
    let raw: String = row.get(0)?;
    Ok(Some(crate::agent::mode::AppMode::parse(&raw)))
}

/// 物理删除空会话：没有任何消息，或工作区字段为空（历史脏数据）。
/// 返回被删除的行数。启动时调用一次，保证侧边栏不被空对话挤满。
pub fn purge_empty_sessions(conn: &Connection) -> Result<usize, rusqlite::Error> {
    conn.execute(
        "DELETE FROM messages WHERE session_id IN (
            SELECT s.id FROM sessions s
            LEFT JOIN messages m ON m.session_id = s.id
            WHERE s.workspace = '' OR m.session_id IS NULL
         )",
        [],
    )?;
    let removed = conn.execute(
        "DELETE FROM sessions WHERE workspace = ''
         OR id NOT IN (SELECT DISTINCT session_id FROM messages)",
        [],
    )?;
    Ok(removed)
}

pub fn delete_session(conn: &Connection, id: &str) -> Result<(), rusqlite::Error> {
    conn.execute("DELETE FROM messages WHERE session_id = ?1", params![id])?;
    conn.execute("DELETE FROM sessions WHERE id = ?1", params![id])?;
    Ok(())
}

pub fn delete_workspace(conn: &Connection, workspace: &str) -> Result<(), rusqlite::Error> {
    conn.execute(
        "DELETE FROM messages WHERE session_id IN (SELECT id FROM sessions WHERE workspace = ?1)",
        params![workspace],
    )?;
    conn.execute("DELETE FROM sessions WHERE workspace = ?1", params![workspace])?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// **C51**：`load_sessions` 必须把 `updated_at` 一并读出来。
    ///
    /// 落盘处（`save_session`）早已写 `updated_at`，但旧查询只挑了
    /// `id/title/workspace`——F2 时间分组（C52）依赖这个字段，漏了就
    /// 全侧栏会话都归到「更早」。这里落库后再读出，断言时间戳非 0 且等值。
    #[test]
    fn load_sessions_includes_updated_at() {
        let dir = std::env::temp_dir().join(format!(
            "aura-db-test-{}-{}",
            std::process::id(),
            "updated_at"
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let conn = open(&dir.join("t.db")).unwrap();

        let id = "sess-updated-at";
        let msgs = vec![serde_json::json!({ "role": "user", "content": "hi" })];
        save_session(&conn, id, "标题", "/tmp/ws", &msgs).unwrap();

        let saved = load_sessions(&conn).unwrap();
        let found = saved.iter().find(|s| s.id == id).expect("应读回该会话");
        assert_eq!(found.title, "标题");
        // now() 写的是秒级真实时间，必然 > 0
        assert!(found.updated_at > 0, "updated_at 应被读回且非 0");

        // 重载连接后字段仍稳定（落库口径一致）
        let conn2 = open(&dir.join("t.db")).unwrap();
        let reloaded = load_sessions(&conn2).unwrap();
        let again = reloaded.iter().find(|s| s.id == id).expect("重载后仍存在");
        assert_eq!(again.updated_at, found.updated_at);
    }

    #[test]
    fn setting_roundtrip_and_upsert() {
        let dir = std::env::temp_dir().join(format!(
            "aura-db-test-{}-{}",
            std::process::id(),
            "setting"
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let conn = open(&dir.join("t.db")).unwrap();

        assert_eq!(get_setting(&conn, "global_rules").unwrap(), None);
        set_setting(&conn, "global_rules", "使用中文回复").unwrap();
        assert_eq!(
            get_setting(&conn, "global_rules").unwrap().as_deref(),
            Some("使用中文回复")
        );
        set_setting(&conn, "global_rules", "使用英文回复").unwrap();
        assert_eq!(
            get_setting(&conn, "global_rules").unwrap().as_deref(),
            Some("使用英文回复")
        );

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn session_persistence_roundtrip() {
        let dir = std::env::temp_dir().join(format!(
            "aura-db-test-{}-{}",
            std::process::id(),
            "session"
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let conn = open(&dir.join("t.db")).unwrap();

        let messages = vec![
            serde_json::json!({ "id": "m1", "role": "user", "content": "你好" }),
            serde_json::json!({ "id": "m2", "role": "assistant", "blocks": [] }),
        ];
        save_session(&conn, "s1", "问候", "/ws", &messages).unwrap();
        let history = vec![serde_json::json!({ "role": "user", "content": "你好" })];
        save_history(&conn, "s1", &history, 1).unwrap();

        let loaded = load_sessions(&conn).unwrap();
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].id, "s1");
        assert_eq!(loaded[0].title, "问候");
        assert_eq!(loaded[0].messages.len(), 2);

        let (restored, model_idx) = load_history(&conn, "s1").unwrap().unwrap();
        assert_eq!(restored, history);
        assert_eq!(model_idx, 1);

        save_session(&conn, "s1", "问候2", "/ws2", &messages[..1]).unwrap();
        let loaded = load_sessions(&conn).unwrap();
        assert_eq!(loaded[0].title, "问候2");
        assert_eq!(loaded[0].messages.len(), 1);
        let (_, model_idx) = load_history(&conn, "s1").unwrap().unwrap();
        assert_eq!(model_idx, 1, "保存 UI 消息不应清空 history");

        delete_session(&conn, "s1").unwrap();
        assert!(load_sessions(&conn).unwrap().is_empty());
        assert!(load_history(&conn, "s1").unwrap().is_none());

        std::fs::remove_dir_all(&dir).ok();
    }

    /// v0.7.0：截断后重新 load 出来的历史必须与截断后的一致。
    ///
    /// 这是「内存与 DB 双写」契约的 DB 侧验证——只改内存的话，
    /// 重启应用后 `load_history` 会把旧的完整历史读回来，用户刚删掉的
    /// 内容又出现了。
    #[test]
    fn truncated_history_persists_and_reloads_consistently() {
        let dir = std::env::temp_dir().join(format!(
            "aura-db-test-{}-{}",
            std::process::id(),
            "truncate"
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let conn = open(&dir.join("t.db")).unwrap();

        save_session(&conn, "s1", "标题", "E:/dev/aura", &[]).unwrap();
        let history = vec![
            serde_json::json!({ "role": "user", "content": "第一个问题" }),
            serde_json::json!({ "role": "assistant", "content": "第一个回答" }),
            serde_json::json!({ "role": "user", "content": "第二个问题" }),
            serde_json::json!({ "role": "assistant", "content": "第二个回答" }),
        ];
        save_history(&conn, "s1", &history, 0).unwrap();

        // 截断到第 1 条用户消息：只留 u1
        let (kept, _) = crate::history::apply_truncation(&history, 1);
        save_history(&conn, "s1", &kept, 0).unwrap();

        let (reloaded, _) = load_history(&conn, "s1").unwrap().unwrap();
        assert_eq!(reloaded, kept);
        assert_eq!(reloaded.len(), 1);
        assert_eq!(reloaded[0]["content"], "第一个问题");
        // 已删掉的内容不能复活
        assert!(!reloaded
            .iter()
            .any(|e| e["content"] == "第二个问题" || e["content"] == "第二个回答"));

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn purge_removes_empty_and_dirty_sessions_only() {
        let dir = std::env::temp_dir().join(format!(
            "aura-db-test-{}-{}",
            std::process::id(),
            "purge"
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let conn = open(&dir.join("t.db")).unwrap();

        let msg = serde_json::json!({ "id": "m1", "role": "user", "content": "hi" });
        // 有消息：保留
        save_session(&conn, "keep", "正常对话", "E:/dev/aura", &[msg]).unwrap();
        // 无消息：应清除
        save_session(&conn, "blank", "新对话", "E:/dev/aura", &[]).unwrap();
        // 模拟 save_history 历史脏行（workspace 为空）
        conn.execute(
            "INSERT OR IGNORE INTO sessions (id, title, workspace, updated_at) VALUES ('dirty','',' ', 0)",
            [],
        )
        .unwrap();

        assert_eq!(load_sessions(&conn).unwrap().len(), 3);
        let removed = purge_empty_sessions(&conn).unwrap();
        assert_eq!(removed, 2);

        let left = load_sessions(&conn).unwrap();
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].id, "keep");

        // 幂等：再次清理不应删掉任何东西
        assert_eq!(purge_empty_sessions(&conn).unwrap(), 0);
        assert_eq!(load_sessions(&conn).unwrap().len(), 1);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn save_history_never_creates_session_row() {
        let dir = std::env::temp_dir().join(format!(
            "aura-db-test-{}-{}",
            std::process::id(),
            "history"
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let conn = open(&dir.join("t.db")).unwrap();

        // 会话行不存在时，save_history 不应凭空插入空 title/workspace 的行
        save_history(&conn, "ghost", &[serde_json::json!({"role":"user"})], 0).unwrap();
        assert!(load_sessions(&conn).unwrap().is_empty());

        // 行存在时正常更新，且不破坏原有 title/workspace
        save_session(&conn, "s1", "标题", "E:/dev/aura", &[]).unwrap();
        save_history(&conn, "s1", &[serde_json::json!({"role":"user"})], 2).unwrap();
        let (hist, idx) = load_history(&conn, "s1").unwrap().unwrap();
        assert_eq!(hist.len(), 1);
        assert_eq!(idx, 2);
        let loaded = load_sessions(&conn).unwrap();
        assert_eq!(loaded[0].title, "标题");
        assert_eq!(loaded[0].workspace, "E:/dev/aura");

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn load_session_workspace_distinguishes_hit_miss_and_empty() {
        let dir = std::env::temp_dir().join(format!(
            "aura-db-test-{}-{}",
            std::process::id(),
            "session-workspace"
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let conn = open(&dir.join("t.db")).unwrap();

        // 命中：返回该会话自己的工作区
        save_session(&conn, "s1", "A", "E:/dev/aura", &[]).unwrap();
        save_session(&conn, "s2", "B", "E:/dev/other", &[]).unwrap();
        assert_eq!(
            load_session_workspace(&conn, "s1").unwrap().as_deref(),
            Some("E:/dev/aura")
        );
        assert_eq!(
            load_session_workspace(&conn, "s2").unwrap().as_deref(),
            Some("E:/dev/other")
        );

        // 未命中：内存新建、尚未落库的会话走这条，由调用方回落全局值
        assert_eq!(load_session_workspace(&conn, "not-yet-saved").unwrap(), None);

        // 空串：脏数据。返回 Some("") 而非 None，调用方需自行 filter——
        // 这里只固定 db 层的原样返回，不替调用方做判断
        conn.execute(
            "UPDATE sessions SET workspace = '' WHERE id = 's2'",
            [],
        )
        .unwrap();
        assert_eq!(
            load_session_workspace(&conn, "s2").unwrap().as_deref(),
            Some("")
        );

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn open_migrates_extended_workspace_keys() {
        let dir = std::env::temp_dir().join(format!(
            "aura-db-test-{}-{}",
            std::process::id(),
            "migration"
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("t.db");

        let conn = open(&path).unwrap();
        save_session(&conn, "s1", "t", "//?/E:/dev/aura", &[]).unwrap();
        save_session(&conn, "s2", "t", "E:/dev/aura", &[]).unwrap();
        drop(conn);

        let conn = open(&path).unwrap();
        let loaded = load_sessions(&conn).unwrap();
        let ws1 = loaded
            .iter()
            .find(|s| s.id == "s1")
            .map(|s| s.workspace.clone());
        let ws2 = loaded
            .iter()
            .find(|s| s.id == "s2")
            .map(|s| s.workspace.clone());
        assert_eq!(ws1.as_deref(), Some("E:/dev/aura"));
        assert_eq!(ws2.as_deref(), Some("E:/dev/aura"));

        std::fs::remove_dir_all(&dir).ok();
    }

    /// v0.4.0 新增列。老库由 migrate() 的 ALTER TABLE 补齐，
    /// 这条测试刻意建一个不含 todos_json 的旧结构库来验证迁移。
    #[test]
    fn open_migrates_legacy_table_without_todos_column() {
        let dir = std::env::temp_dir().join(format!(
            "aura-db-test-{}-{}",
            std::process::id(),
            "legacy-todos"
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("legacy.db");

        // 手工造一个 v0.3.x 结构的库：有会话行，但没有 todos_json 列
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "CREATE TABLE sessions (
                 id TEXT PRIMARY KEY,
                 title TEXT NOT NULL,
                 workspace TEXT NOT NULL,
                 history_json TEXT NOT NULL DEFAULT '[]',
                 model_idx INTEGER NOT NULL DEFAULT 0,
                 updated_at INTEGER NOT NULL DEFAULT 0
             );
             INSERT INTO sessions (id, title, workspace, updated_at)
             VALUES ('old', '旧会话', 'E:/dev/aura', 1);",
        )
        .unwrap();
        drop(conn);

        // 重新打开应完成迁移，且旧会话行不能丢
        let conn = open(&path).unwrap();
        let loaded = load_sessions(&conn).unwrap();
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].id, "old");
        assert_eq!(loaded[0].title, "旧会话");
        assert!(loaded[0].todos.is_empty(), "旧会话默认空清单");

        std::fs::remove_dir_all(&dir).ok();
    }

    /// 迁移必须可重复执行：open() 每次启动都会跑 migrate()，
    /// 第二次运行若再 ALTER 一次会直接报错。
    #[test]
    fn migration_is_idempotent() {
        let dir = std::env::temp_dir().join(format!(
            "aura-db-test-{}-{}",
            std::process::id(),
            "idempotent"
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("t.db");
        let conn = open(&path).unwrap();
        drop(conn);
        // 第二次 open 再次执行 migrate，不应因列已存在而失败
        let conn = open(&path).unwrap();
        drop(conn);
        let _ = open(&path).unwrap();

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn todos_roundtrip_and_survive_message_saves() {
        let dir = std::env::temp_dir().join(format!(
            "aura-db-test-{}-{}",
            std::process::id(),
            "todos"
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("t.db");
        let conn = open(&path).unwrap();
        save_session(&conn, "s1", "t", "E:/dev/aura", &[]).unwrap();

        let todos = vec![
            crate::agent::Todo::new("s1", "建表"),
            crate::agent::Todo {
                id: "s2".into(),
                title: "写测试".into(),
                status: crate::agent::TodoStatus::Done,
            },
        ];
        save_todos(&conn, "s1", &todos).unwrap();

        // 保存 UI 消息（全量重写 messages）不应影响独立列
        save_session(
            &conn,
            "s1",
            "t",
            "E:/dev/aura",
            &[serde_json::json!({"id":"m1","role":"user","content":"hi"})],
        )
        .unwrap();

        let loaded = load_sessions(&conn).unwrap();
        let s = loaded.iter().find(|s| s.id == "s1").unwrap();
        assert_eq!(s.todos.len(), 2);
        assert_eq!(s.todos[0].title, "建表");
        // 关键：状态枚举必须原样往返，否则前端读到的是错的进度
        assert_eq!(s.todos[1].status, crate::agent::TodoStatus::Done);
        assert_eq!(s.messages.len(), 1);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn load_todos_on_missing_session_is_empty_not_error() {
        let dir = std::env::temp_dir().join(format!(
            "aura-db-test-{}-{}",
            std::process::id(),
            "no-session"
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let conn = open(&dir.join("t.db")).unwrap();
        assert!(load_todos(&conn, "nope").unwrap().is_empty());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn save_todos_does_not_create_ghost_session() {
        // 会话行只由 save_session 创建；save_todos 若 INSERT 会写出
        // title='' 的脏行，让侧边栏多出空白工作区分组
        let dir = std::env::temp_dir().join(format!(
            "aura-db-test-{}-{}",
            std::process::id(),
            "ghost"
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let conn = open(&dir.join("t.db")).unwrap();
        save_todos(&conn, "ghost", &[crate::agent::Todo::new("s1", "任务")]).unwrap();
        assert!(load_sessions(&conn).unwrap().is_empty());
        std::fs::remove_dir_all(&dir).ok();
    }

    /// v0.6.2：时间线的读写往返与**对话级隔离**。
    ///
    /// 隔离是这张表的核心语义：两个会话的记录混在一起就没意义了。
    #[test]
    fn timeline_round_trip_and_session_isolation() {
        let dir = std::env::temp_dir().join(format!("aura-db-test-{}-timeline", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let conn = open(&dir.join("timeline.db")).unwrap();

        use crate::timeline::{EntryKind, TimelineEntry};

        let e1 = TimelineEntry::new("s1", 0, 1000, 0, EntryKind::User, "你好");
        let e2 = TimelineEntry::new("s1", 1, 2000, 1, EntryKind::Tool, "Read a.rs")
            .with_detail("参数：{}")
            .with_duration(42);
        let e3 = TimelineEntry::new("s2", 0, 3000, 0, EntryKind::User, "另一个会话");
        add_timeline_entry(&conn, &e1).unwrap();
        add_timeline_entry(&conn, &e2).unwrap();
        add_timeline_entry(&conn, &e3).unwrap();

        // 只取得到本会话的记录
        let rows = load_timeline(&conn, "s1").unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].title, "你好");
        assert_eq!(rows[0].kind, EntryKind::User);
        assert_eq!(rows[1].kind, EntryKind::Tool);
        assert_eq!(rows[1].duration_ms, Some(42));
        assert_eq!(rows[1].detail.as_deref(), Some("参数：{}"));
        assert!(rows[1].ok);

        // 另一个会话只看到自己那条
        let other = load_timeline(&conn, "s2").unwrap();
        assert_eq!(other.len(), 1);
        assert_eq!(other[0].title, "另一个会话");

        // 同 seq 覆盖而不是产生重复行
        let mut dup = e1.clone();
        dup.title = "改过的".into();
        add_timeline_entry(&conn, &dup).unwrap();
        let rows = load_timeline(&conn, "s1").unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].title, "改过的");

        // 删除会话时一并清掉
        delete_timeline(&conn, "s1").unwrap();
        assert!(load_timeline(&conn, "s1").unwrap().is_empty());

        std::fs::remove_dir_all(&dir).ok();
    }

    /// v0.6.2：路径白名单的读写往返。
    ///
    /// 内置项（builtin=1）必须删不掉——它是「技能目录」这个默认授权，
    /// 用户可以在设置里看到它，但不该能移除掉整个能力。
    #[test]
    fn allowlist_round_trip() {
        let dir = std::env::temp_dir().join(format!("aura-db-test-{}-allowlist", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let conn = open(&dir.join("allowlist.db")).unwrap();

        assert!(load_allowlist(&conn).unwrap().is_empty());

        add_allowlist(&conn, "C:/data", "数据目录", false).unwrap();
        add_allowlist(&conn, "C:/app/skills/local", "技能目录", true).unwrap();

        let rows = load_allowlist(&conn).unwrap();
        assert_eq!(rows.len(), 2);
        // 内置项排在前面（ORDER BY builtin DESC）
        assert!(rows[0].builtin);
        assert_eq!(rows[0].label, "技能目录");
        assert!(!rows[1].builtin);
        assert_eq!(rows[1].path, "C:/data");

        // 同路径重复添加只更新名字，不新增行
        add_allowlist(&conn, "C:/data", "新名字", false).unwrap();
        let rows = load_allowlist(&conn).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[1].label, "新名字");

        // 内置项删不掉
        assert!(!remove_allowlist(&conn, "C:/app/skills/local").unwrap());
        assert_eq!(load_allowlist(&conn).unwrap().len(), 2);

        // 用户项能删
        assert!(remove_allowlist(&conn, "C:/data").unwrap());
        assert_eq!(load_allowlist(&conn).unwrap().len(), 1);

        std::fs::remove_dir_all(&dir).ok();
    }

    /// v0.6.1 技能状态表：按 name 覆盖、禁用名单只由 enabled=0 产生、
    /// 删除行后回到「默认启用」的语义。
    #[test]
    fn skill_states_round_trip() {
        let dir = std::env::temp_dir().join(format!("aura-db-test-{}-skills", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let conn = open(&dir.join("skills.db")).unwrap();

        // 空表：没有记录（调用方按「默认启用」处理），禁用名单为空
        assert!(load_skill_rows(&conn).unwrap().is_empty());
        assert!(disabled_skill_names(&conn).unwrap().is_empty());

        set_skill_enabled(&conn, "demo", "E:/skills/local/demo", "local", false).unwrap();
        let rows = load_skill_rows(&conn).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].name, "demo");
        assert!(!rows[0].enabled);
        assert_eq!(rows[0].source, "local");
        assert_eq!(disabled_skill_names(&conn).unwrap(), vec!["demo".to_string()]);

        // 再启用：同名覆盖，不新增行
        set_skill_enabled(&conn, "demo", "E:/skills/local/demo", "local", true).unwrap();
        let rows = load_skill_rows(&conn).unwrap();
        assert_eq!(rows.len(), 1);
        assert!(rows[0].enabled);
        assert!(disabled_skill_names(&conn).unwrap().is_empty());

        // 删除行后回到「无记录」状态，而不是留下一条 enabled=1 的残行
        remove_skill_row(&conn, "demo").unwrap();
        assert!(load_skill_rows(&conn).unwrap().is_empty());

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn skill_sources_round_trip() {
        let dir = std::env::temp_dir().join(format!("aura-db-test-{}-sources", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let conn = open(&dir.join("sources.db")).unwrap();

        // 官方源不入库，空表就是「只有官方源」
        assert!(load_skill_sources(&conn).unwrap().is_empty());

        add_skill_source(&conn, "https://raw.githubusercontent.com/team/skills/HEAD/", "skills")
            .unwrap();
        add_skill_source(&conn, "https://raw.githubusercontent.com/other/kit/HEAD/", "kit")
            .unwrap();
        let rows = load_skill_sources(&conn).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].name, "kit", "按名字排序，界面顺序稳定");

        // 同 url 再添加：只改名，不新增行
        add_skill_source(&conn, "https://raw.githubusercontent.com/team/skills/HEAD/", "团队技能")
            .unwrap();
        let rows = load_skill_sources(&conn).unwrap();
        assert_eq!(rows.len(), 2);
        assert!(rows.iter().any(|r| r.name == "团队技能"));

        remove_skill_source(&conn, "https://raw.githubusercontent.com/other/kit/HEAD/").unwrap();
        assert_eq!(load_skill_sources(&conn).unwrap().len(), 1);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn plugin_tables_round_trip() {
        let dir = std::env::temp_dir().join(format!("aura-db-test-{}-plugins", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let conn = open(&dir.join("plugins.db")).unwrap();

        assert!(load_plugin_rows(&conn).unwrap().is_empty());
        upsert_plugin_row(
            &conn,
            "plugin-market",
            "插件市场",
            "1.0.0",
            "E:/data/plugins/market/plugin-market",
            "official",
            true,
        )
        .unwrap();
        let rows = load_plugin_rows(&conn).unwrap();
        assert_eq!(rows.len(), 1);
        assert!(rows[0].enabled);

        // 启停只改状态，不插新行
        assert!(set_plugin_enabled_row(&conn, "plugin-market", false).unwrap());
        assert!(!set_plugin_enabled_row(&conn, "missing", true).unwrap());
        assert!(!load_plugin_row(&conn, "plugin-market").unwrap().unwrap().enabled);

        // 更新覆盖元信息并保留行
        upsert_plugin_row(
            &conn,
            "plugin-market",
            "插件市场",
            "1.1.0",
            "E:/data/plugins/market/plugin-market",
            "official",
            true,
        )
        .unwrap();
        let row = load_plugin_row(&conn, "plugin-market").unwrap().unwrap();
        assert_eq!(row.version, "1.1.0");
        assert!(row.enabled);

        remove_plugin_row(&conn, "plugin-market").unwrap();
        assert!(load_plugin_rows(&conn).unwrap().is_empty());

        // 自定义源：独立于 skill_sources
        add_plugin_source(&conn, "https://raw.githubusercontent.com/a/b/HEAD/", "b").unwrap();
        assert_eq!(load_plugin_sources(&conn).unwrap().len(), 1);
        assert!(load_skill_sources(&conn).unwrap().is_empty());
        remove_plugin_source(&conn, "https://raw.githubusercontent.com/a/b/HEAD/").unwrap();

        std::fs::remove_dir_all(&dir).ok();
    }

    /// 安全事件：倒序、limit 生效、字段原样回读。
    #[test]
    fn security_events_round_trip_newest_first() {
        let dir = std::env::temp_dir().join(format!("aura-db-sec-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let conn = open(&dir.join("t.db")).unwrap();

        for i in 0..3 {
            add_security_event(
                &conn,
                1_700_000_000_000 + i,
                "s1",
                "blocked_command",
                &format!("cmd-{i}"),
                "递归删除",
                "cmd_rm_root",
            )
            .unwrap();
        }
        let rows = list_security_events(&conn, 10).unwrap();
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0].subject, "cmd-2", "最新的排最前");
        assert_eq!(rows[0].rule_id, "cmd_rm_root");
        assert_eq!(rows[0].session_id, "s1");

        // limit 取的是「最近 N 条」，不是最早 N 条
        let two = list_security_events(&conn, 2).unwrap();
        assert_eq!(two.len(), 2);
        assert_eq!(two[0].subject, "cmd-2");
        assert_eq!(two[1].subject, "cmd-1");

        std::fs::remove_dir_all(&dir).ok();
    }


    /// 增量落库：追加、覆盖最后一条、截断后继续追加，seq 都要连续。
    #[test]
    fn agent_history_appends_incrementally() {
        let dir = std::env::temp_dir().join(format!("aura-db-hist-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let conn = open(&dir.join("t.db")).unwrap();

        let msg = |role: &str, content: &str| serde_json::json!({"role": role, "content": content});

        // 首轮：两条
        append_history(&conn, "s1", 0, &[msg("user", "一"), msg("assistant", "二")]).unwrap();
        assert_eq!(count_agent_history(&conn, "s1").unwrap(), 2);
        let (history, _) = load_history(&conn, "s1").unwrap().unwrap();
        assert_eq!(history.len(), 2);
        assert_eq!(history[0]["content"], "一");
        assert_eq!(history[1]["content"], "二");

        // 次轮：只追加一条
        append_history(&conn, "s1", 2, &[msg("user", "三")]).unwrap();
        assert_eq!(count_agent_history(&conn, "s1").unwrap(), 3);
        let (history, _) = load_history(&conn, "s1").unwrap().unwrap();
        assert_eq!(history.len(), 3);
        assert_eq!(history[2]["content"], "三");

        // 覆盖最后一条（流式改写）
        replace_last(&conn, "s1", 2, &msg("user", "三（改过）")).unwrap();
        let (history, _) = load_history(&conn, "s1").unwrap().unwrap();
        assert_eq!(history[2]["content"], "三（改过）");

        // 截断到 1 条后继续追加，seq 不能错位
        truncate_agent_history(&conn, "s1", 1).unwrap();
        assert_eq!(count_agent_history(&conn, "s1").unwrap(), 1);
        append_history(&conn, "s1", 1, &[msg("user", "新的一轮")]).unwrap();
        let (history, _) = load_history(&conn, "s1").unwrap().unwrap();
        assert_eq!(history.len(), 2);
        assert_eq!(history[0]["content"], "一");
        assert_eq!(history[1]["content"], "新的一轮");

        std::fs::remove_dir_all(&dir).ok();
    }

    // ---- v0.10.0 会话级应用模式迁移 ----

    /// 老库没有 mode 列：open() 自动补列，旧会话默认 code。
    #[test]
    fn open_migrates_legacy_table_without_mode_column() {
        let dir = std::env::temp_dir().join(format!(
            "aura-db-test-{}-{}",
            std::process::id(),
            "legacy-mode"
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("legacy.db");
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "CREATE TABLE sessions (
                 id TEXT PRIMARY KEY,
                 title TEXT NOT NULL,
                 workspace TEXT NOT NULL,
                 history_json TEXT NOT NULL DEFAULT '[]',
                 model_idx INTEGER NOT NULL DEFAULT 0,
                 todos_json TEXT NOT NULL DEFAULT '[]',
                 updated_at INTEGER NOT NULL DEFAULT 0
             );
             INSERT INTO sessions (id, title, workspace, updated_at)
             VALUES ('old', '旧会话', 'E:/dev/aura', 1);",
        )
        .unwrap();
        drop(conn);

        let conn = open(&path).unwrap();
        let loaded = load_sessions(&conn).unwrap();
        let old = loaded.iter().find(|s| s.id == "old").unwrap();
        assert_eq!(old.mode, "code", "旧会话必须默认归入 Code 模式");
        assert_eq!(
            load_session_app_mode(&conn, "old").unwrap(),
            Some(crate::agent::mode::AppMode::Code)
        );
        assert_eq!(load_session_app_mode(&conn, "missing").unwrap(), None);

        std::fs::remove_dir_all(&dir).ok();
    }

    /// 迁移必须幂等且不得覆盖已绑定的 work 会话。
    #[test]
    fn mode_migration_is_idempotent_and_preserves_work_sessions() {
        let dir = std::env::temp_dir().join(format!(
            "aura-db-test-{}-{}",
            std::process::id(),
            "mode-idempotent"
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("t.db");
        let conn = open(&path).unwrap();
        save_session_with_mode(&conn, "w1", "办公", "E:/docs", "work", &[]).unwrap();
        save_session(&conn, "c1", "代码", "E:/dev/aura", &[]).unwrap();
        drop(conn);

        for _ in 0..2 {
            let conn = open(&path).unwrap();
            let loaded = load_sessions(&conn).unwrap();
            let w = loaded.iter().find(|s| s.id == "w1").unwrap();
            let c = loaded.iter().find(|s| s.id == "c1").unwrap();
            assert_eq!(w.mode, "work");
            assert_eq!(c.mode, "code");
            assert_eq!(
                load_session_app_mode(&conn, "w1").unwrap(),
                Some(crate::agent::mode::AppMode::Work)
            );
        }

        // 重命名/重存同一会话不应丢失模式
        let conn = open(&path).unwrap();
        save_session_with_mode(&conn, "w1", "办公改名", "E:/docs", "work", &[]).unwrap();
        assert_eq!(
            load_session_app_mode(&conn, "w1").unwrap(),
            Some(crate::agent::mode::AppMode::Work)
        );
        // 脏值（历史手工写入）读取时归一为 code
        conn.execute("UPDATE sessions SET mode = 'bogus' WHERE id = 'w1'", [])
            .unwrap();
        let loaded = load_sessions(&conn).unwrap();
        assert_eq!(loaded.iter().find(|s| s.id == "w1").unwrap().mode, "code");

        std::fs::remove_dir_all(&dir).ok();
    }

}
