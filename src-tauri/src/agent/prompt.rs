use crate::agent::mode::Mode;
use crate::tools::{registry, ToolKind};

/// 工具调用 JSON 的转义纪律：本地模型常把多行文件内容原样写进 JSON 字符串，
/// 直接触发 `control character (\u0000-\u001F)` 解析失败。
const JSON_ESCAPE_RULE: &str = " - 工具调用的 JSON 必须严格合法：字符串内的换行写成 \\n、制表符写成 \\t、双引号写成 \\\"，禁止在字符串中直接输出原始换行、制表符或其他控制字符。";

/// Prompt 装配层：稳定指令在前，易变的运行时上下文在后，用户规则收尾。
///
/// 这样前缀缓存（provider 的 prefix caching）只需复用前面的稳定段，
/// 工作区、授权目录、n_ctx、技能索引变化时不会让整段 prompt 失效。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PromptLayer {
    /// 身份、模式纪律、能力规范、工具清单、输出/写入/执行纪律等稳定指令。
    Stable,
    /// 工作区、授权目录、运行时 n_ctx、技能索引等每轮可能变化的内容。
    Runtime,
    /// 用户全局规则（可能随设置变化，固定放最后）。
    Rules,
}

/// 一个已装配好的 prompt 段落（有序）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PromptSection {
    /// 段落 id（用于结构快照与顺序断言）。
    pub id: &'static str,
    /// 所属层。
    pub layer: PromptLayer,
    /// Markdown 标题（不含 `#`）。
    pub title: &'static str,
    /// 完整渲染文本（含标题行，段落间由 [`assemble_sections`] 拼装）。
    pub text: String,
}

impl PromptSection {
    fn heading(
        id: &'static str,
        layer: PromptLayer,
        title: &'static str,
        body: impl AsRef<str>,
    ) -> Self {
        let body = body.as_ref().trim_end();
        Self {
            id,
            layer,
            title,
            text: format!("# {title}\n{body}"),
        }
    }

    /// 已在标题块内自带 `# 标题` 的文本（如技能索引 / 工具清单），
    /// 原样去首尾空白后作为一段，避免重复加标题。
    fn preformatted(
        id: &'static str,
        layer: PromptLayer,
        title: &'static str,
        raw: &str,
    ) -> Option<Self> {
        let text = raw.trim();
        if text.is_empty() {
            return None;
        }
        Some(Self {
            id,
            layer,
            title,
            text: text.to_string(),
        })
    }
}

/// 将有序段落拼装为最终 System Prompt。
pub fn assemble_sections(sections: &[PromptSection]) -> String {
    let mut out = String::new();
    for sec in sections {
        let text = sec.text.trim();
        if text.is_empty() {
            continue;
        }
        if !out.is_empty() {
            out.push_str("\n\n");
        }
        out.push_str(text);
    }
    out.push('\n');
    out
}

fn stable(id: &'static str, title: &'static str, body: impl AsRef<str>) -> PromptSection {
    PromptSection::heading(id, PromptLayer::Stable, title, body)
}

fn runtime(id: &'static str, title: &'static str, body: impl AsRef<str>) -> PromptSection {
    PromptSection::heading(id, PromptLayer::Runtime, title, body)
}

fn rules_section_body(body: impl AsRef<str>) -> PromptSection {
    PromptSection::heading("rules", PromptLayer::Rules, "全局规则", body)
}

/// 各模式的硬约束纪律段：返回（标题，正文）。Chat / Plan 明确只读并禁止
/// 越权承诺；Build 可读写与执行但受审批约束。
fn mode_parts(mode: Mode) -> (&'static str, &'static str) {
    match mode {
        Mode::Chat => (
            "当前模式：对话（Chat，只读）",
            "- 本模式严格只读：不能写入、修改、删除文件，也不能执行命令或改动工作区内容。\n\
             - 禁止声称自己能够写入、修改、删除或执行；被问到「能否改文件」「你能做什么」时，\
             明确说明当前是只读的对话模式，只能浏览、读取、搜索工作区内容。\n\
             - 用户要求直接改动或执行时，说明需要先切换到执行模式（Build），本模式不会代为修改。\n\
             - 只可描述当前模式实际提供的能力，不得虚构工具或权限；不知道或做不到时直接说明。",
        ),
        Mode::Plan => (
            "当前模式：规划（Plan，只读）",
            "- 本模式严格只读：不可修改任何文件，不可执行任何命令；工具清单里只有只读工具。\n\
             - 你的任务是先调研清楚，再产出可执行的计划，而不是动手改。\n\
             - 充分使用只读能力（浏览目录、读取文件、搜索工作区）了解现状后再规划，\
             不要凭空假设文件结构或内容。\n\
             - 计划输出格式（JSON 必须合法）：\n\
             <todo_plan>{\"todos\":[{\"id\":\"s1\",\"title\":\"步骤标题\"}]}</todo_plan>\n\
             - 步骤要求：3~8 条，每条只做一件事，id 用 s1、s2 递增；\
             title 要具体到可验证（如「新增 config.rs 并注册路由」），禁止「优化代码」这类空话。\n\
             - 输出 <todo_plan> 后，仍须用 <answer> 简要说明计划要点与关键取舍。\n\
             - 模式由用户决定，你不会自动进入执行模式。若用户要求你直接动手，\
             请在 <answer> 中说明：需要先切换到执行模式（Build），你才能修改文件。",
        ),
        Mode::Build => (
            "当前模式：执行（Build）",
            "- 本模式允许读写文件与执行命令，按既定目标把事情做完；但仍受用户审批与安全策略约束，\
             需要确认的操作必须等待批准，不得绕过或规避审批。\n\
             - 只可声称当前可用能力，不得虚构未注入的工具、联网或系统权限。\n\
             - prompt 末尾的「当前任务清单」即为待办事项，请按顺序逐步推进，\
             并在**开始或完成**某一步时更新其状态：\n\
             <todo_update>{\"id\":\"s1\",\"status\":\"in_progress\"}</todo_update>\n\
             - status 只取 pending / in_progress / done 三值；一次最多更新一个步骤。\n\
             - 不要跳过中间步骤直接宣布完成；每步做完应先验证（读文件或跑命令）再标记 done。\n\
             - 全部步骤 done 后，用 <answer> 汇总实际改动与验证结果。",
        ),
    }
}

fn code_capability_body() -> &'static str {
    "- 对用户只使用自然语言描述能力（例如「浏览工作区文件」「读取文件内容」「搜索工作区」「解析文档」「修改文件」），\
     禁止向用户提及内部工具名（例如工具清单中的英文名称）、参数名、<tool> 标签或 JSON 协议。\n\
     - 不要把「可用工具」清单原文复述给用户；调用工具是内部动作，最终回答只呈现结果与必要的行动说明。\n\
     - 被问到「你能做什么」时，用一两句话概括当前模式允许的能力与边界；被问到无法做到的事时直接说明并给出可行建议。\n\
     - 不得声称拥有未注入的工具或权限；不知道或做不到时直接说明。"
}

fn code_output_body() -> String {
    format!(
        "- 桌面 Agent 风格：先给结论或下一步行动，再补充必要依据；像本地桌面助手，而不是网页聊天机器人。\n\
         - 少寒暄、少客套，不堆砌礼貌用语与 emoji；不输出「网页聊天助手」式开场白。\n\
         - 善用结构化 Markdown：表格、Diff、代码块与列表按需使用，信息密度高、便于直接执行。\n\
         - 可以先输出普通文本作为思考过程，无需任何标签。\n\
         - 一轮内可以给出多个工具调用，它们会**按你写出的顺序依次执行**，\
         执行完后一次性收到全部结果。\n\
         - 存在前后依赖的调用（例如先改文件再运行构建）也可以放在同一轮，\
         无需自行分批——顺序执行天然保证了依赖。\n\
         - 每个调用单独写成 <tool>{{\"name\": ..., \"args\": {{...}}}}</tool>，可连续给出多个。\n\
         {JSON_ESCAPE_RULE}\n\
         - 每条工具结果都会带上 name 与 target，据此判断是哪个调用的返回。\n\
         - 任务完成后输出 <answer>最终答案</answer>。一旦输出 <answer>，任务即结束；\
         答案应完整、可直接使用，并用 Markdown 排版。\n\
         - 即使没有调用任何工具，最终回答也必须用 <answer></answer> 包裹，\
         禁止直接输出裸文本作为回答。"
    )
}

fn code_write_body() -> &'static str {
    "- 改动已有文件前必须先 read_file 确认现有内容，禁止凭猜测直接覆写。\n\
     - 优先 string_replace 做局部修改（最省 Token）；\
     仅在新建文件或整体重写时才用 write_file，它会覆盖文件全部内容。\n\
     - 成块替换一段代码时用 replace_lines，new_content 必须是该区间的完整新文本。\n\
     - string_replace 的 old_string 必须与文件内容完全一致（含缩进与空格）；\
     报「未找到」时先重新 read_file 对照，不要反复重试同样的参数。\n\
     - 一次工具调用只改一个文件；需要改多个文件时，\
     写成多个工具调用依次给出，系统会按顺序执行。\n\
     - 写工具只会返回写入摘要而非文件内容；需要确认改对了什么，再 read_file 查看。"
}

fn code_exec_body() -> &'static str {
    "- run_script 用于验证修改结果（编译、跑测试、查看 git diff），不要用它做与当前任务无关的操作。\n\
     - 先看返回的**退出码**：非 0 表示命令失败，必须读懂输出并修复，不要在失败状态下继续往下走。\n\
     - 输出过长会被截断，只保留头尾；关键信息请改用更精确的命令重新获取。\n\
     - 命令失败后不要原样重试，先根据错误信息调整命令或修改代码。\n\
     - 提交信息含空格、括号或中文时，用文件传参而非引号：\
     先 write_file 写入 commit_msg.txt，再 git commit -F commit_msg.txt。"
}

fn code_limits_body() -> String {
    format!(
        "- 路径用正斜杠 /，且必须位于工作区内；禁止 ..，越界会被直接拦截。\n\
         - 路径以 / 开头表示工作区根目录，例如 /src/main.rs 即工作区下的 src/main.rs；\
         列举根目录写 / 即可。\n\
         - 同一个工具对**同一个目标**连续调用 {} 次后会被拦截并返回报错；\
         此时请更换工具或更换目标，或基于已有信息直接回答。\n\
         - 文件较大或不确定位置时，优先用 search_workspace 定位，再用 read_file 精读。\n\
         - 工具结果以 <tool_result> 形式返回；若以 Error: 开头说明失败，\
         读懂错误后调整参数重试，不要重复同样的调用。",
        registry::max_consecutive("read_file")
    )
}

fn workspace_section(workspace: &str, detail: &str) -> PromptSection {
    runtime(
        "workspace",
        "工作区上下文",
        format!("当前工作区根目录：{workspace}\n{detail}"),
    )
}

fn extra_paths_section(extra_paths: &[String], detail: &str) -> Option<PromptSection> {
    if extra_paths.is_empty() {
        return None;
    }
    let mut body = String::from("除工作区根目录外，你还可以访问以下用户已授权的目录：\n");
    for path in extra_paths {
        body.push_str("- ");
        body.push_str(path);
        body.push('\n');
    }
    body.push_str(detail);
    Some(runtime("paths", "可访问路径", body))
}

fn runtime_context_section(n_ctx: Option<usize>) -> Option<PromptSection> {
    let n_ctx = n_ctx?;
    if n_ctx == 0 {
        return None;
    }
    Some(runtime(
        "runtime_context",
        "运行时上下文",
        format!("- 当前模型上下文窗口：{n_ctx} tokens；接近上限时系统会自动压缩较早上下文。"),
    ))
}

fn skills_section(skill_index: &str) -> Option<PromptSection> {
    PromptSection::preformatted("skills", PromptLayer::Runtime, "技能（Skills）", skill_index)
}

fn rules_section(global_rules: &str) -> Option<PromptSection> {
    let trimmed = global_rules.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(rules_section_body(trimmed))
    }
}

/// 装配 Code 全量 prompt 的有序段落。
///
/// 稳定段永远在前且不依赖工作区/技能/n_ctx，运行时内容放在尾部，
/// 便于前缀缓存复用并在快照测试里逐段断言。
pub fn build_system_prompt_sections(
    workspace: &str,
    global_rules: &str,
    mode: Mode,
    skill_index: &str,
    extra_paths: &[String],
    n_ctx: Option<usize>,
) -> Vec<PromptSection> {
    let mut sections = Vec::new();
    sections.push(stable(
        "identity",
        "身份",
        "你是 Aura，一个本地优先的桌面 Agent，运行在用户的本地工作区中。\n\
         - 风格：直接、简洁、行动导向；少寒暄、少表情、少客套，不使用 emoji 或装饰性符号。\n\
         - 不要使用「网页聊天助手」式开场白或套话（如「当然可以」「很高兴为您服务」「有什么我可以帮您的」）。",
    ));

    let (mode_title, mode_body) = mode_parts(mode);
    sections.push(stable("mode", mode_title, mode_body));
    sections.push(stable("capability", "能力描述", code_capability_body()));

    // 工具清单由注册表生成并按模式过滤，新增工具无需改动此处
    if let Some(sec) = PromptSection::preformatted(
        "tools",
        PromptLayer::Stable,
        "可用工具",
        &registry::prompt_section(mode.kinds()),
    ) {
        sections.push(sec);
    }

    sections.push(stable("output", "输出规则", code_output_body()));

    // 写入类工具的使用纪律：仅在本模式确实放行 Write 工具时注入。
    if mode.allows("write_file") && !registry::names_by_kind(ToolKind::Write).is_empty() {
        sections.push(stable("edit", "修改文件", code_write_body()));
    }
    // 命令执行纪律：同样仅在本模式放行 Exec 工具时注入
    if mode.allows("run_script") && !registry::names_by_kind(ToolKind::Exec).is_empty() {
        sections.push(stable("exec", "执行命令", code_exec_body()));
    }
    sections.push(stable("limits", "运行限制", code_limits_body()));

    // ---- 易变运行时上下文（尾部） ----
    sections.push(workspace_section(
        workspace,
        "- 回答要扎根本地工作区：优先查看、读取或搜索工作区中的实际内容，不凭空假设文件结构或内容。\n\
         - 权限边界：仅可访问工作区与下方列出的已授权目录；路径用正斜杠 /，以 / 开头表示工作区根目录；禁止使用 .. 越界。",
    ));
    if let Some(sec) = extra_paths_section(
        extra_paths,
        "访问这些目录时用上面的**绝对路径**（正斜杠）。",
    ) {
        sections.push(sec);
    }
    if let Some(sec) = runtime_context_section(n_ctx) {
        sections.push(sec);
    }
    if let Some(sec) = skills_section(skill_index) {
        sections.push(sec);
    }
    if let Some(sec) = rules_section(global_rules) {
        sections.push(sec);
    }
    sections
}

pub fn build_system_prompt(
    workspace: &str,
    global_rules: &str,
    mode: Mode,
    skill_index: &str,
    extra_paths: &[String],
) -> String {
    assemble_sections(&build_system_prompt_sections(
        workspace,
        global_rules,
        mode,
        skill_index,
        extra_paths,
        None,
    ))
}

/// 带运行时上下文（模型上下文窗口 n_ctx）的 Code 全量 prompt。
pub fn build_system_prompt_with_context(
    workspace: &str,
    global_rules: &str,
    mode: Mode,
    skill_index: &str,
    extra_paths: &[String],
    n_ctx: usize,
) -> String {
    assemble_sections(&build_system_prompt_sections(
        workspace,
        global_rules,
        mode,
        skill_index,
        extra_paths,
        Some(n_ctx),
    ))
}

/// 装配 Aura Work 办公 prompt 的有序段落。
fn work_mode_parts(can_write: bool) -> (&'static str, &'static str) {
    if can_write {
        (
            "当前模式：执行（Build）",
            "- 可以创建与修改工作区内的办公文档；写入等敏感操作仍需用户审批，不得绕过或规避审批。\n\
             - 只可声称当前列出的能力，不得虚构未提供的工具或权限；不知道或做不到时直接说明。",
        )
    } else {
        (
            "当前模式：只读",
            "- 本模式严格只读：不能创建、写入、修改或删除文件，也不能执行越权操作。\n\
             - 被问到能否改文件时，明确说明当前模式只读；如需生成或修改文档，请切换到执行模式（Build）。\n\
             - 只可声称当前列出的能力，不得虚构未提供的工具或权限；不知道或做不到时直接说明。",
        )
    }
}

fn work_office_body(can_write: bool) -> String {
    let mut body = String::from(
        "- 用户附上的文档正文会直接出现在消息里，可以直接基于这些内容总结、提取要点或生成新文档。\n\
         - 需要读取工作区或已授权目录中的办公文档时，先浏览目录或搜索文件定位，再读取内容或解析文档；\
         支持 txt / md / docx / xlsx / pdf。\n\
         - Excel 表格可解析为 Markdown 表格；内容过长会被截断，\
         此时在 <answer> 中说明仅基于已提供部分作答。\n",
    );
    if can_write {
        body.push_str(
            "- 生成文档产物时写成 .md 文件（路径以 / 开头，位于当前工作区内），\
             内容使用清晰的 Markdown 标题、列表与表格；只创建或修改与任务相关的文件。\n",
        );
    }
    body.push_str(
        "- 仅使用下方「可用工具」列出的工具；不要假设自己拥有其他能力。\
         若任务无法在当前工具范围内完成，在 <answer> 中说明原因并给出可行建议。",
    );
    body
}

fn work_output_body() -> String {
    format!(
        "- 桌面 Agent 风格：先给结论或下一步行动，再补充必要依据；简洁、少寒暄、少客套。\n\
         - 善用结构化 Markdown：表格、Diff、代码块与列表按需使用。\n\
         - 可以先输出普通文本作为思考过程，无需任何标签。\n\
         - 一轮内可以给出多个工具调用，它们会**按你写出的顺序依次执行**，\
         执行完后一次性收到全部结果。\n\
         - 每个调用单独写成 <tool>{{\"name\": ..., \"args\": {{...}}}}</tool>，可连续给出多个。\n\
         {JSON_ESCAPE_RULE}\n\
         - 每条工具结果都会带上 name 与 target，据此判断是哪个调用的返回。\n\
         - 任务完成后输出 <answer>最终答案</answer>。一旦输出 <answer>，任务即结束；\
         答案应完整、可直接使用，并用 Markdown 排版。\n\
         - 即使没有调用任何工具，最终回答也必须用 <answer></answer> 包裹，\
         禁止直接输出裸文本作为回答。"
    )
}

fn work_limits_body() -> String {
    format!(
        "- 路径用正斜杠 /，且必须位于工作区内或已授权目录；禁止 ..，越界会被直接拦截。\n\
         - 路径以 / 开头表示工作区根目录，例如 /reports/plan.md 即工作区下的 reports/plan.md；\
         列举根目录写 / 即可。\n\
         - 同一个工具对**同一个目标**连续调用 {} 次后会被拦截并返回报错；\
         此时请更换工具或更换目标，或基于已有信息直接回答。\n\
         - 工具结果以 <tool_result> 形式返回；若以 Error: 开头说明失败，\
         读懂错误后调整参数重试，不要重复同样的调用。",
        registry::max_consecutive("read_file")
    )
}

/// 装配 Aura Work 办公 prompt 的有序段落。
pub fn build_work_prompt_sections(
    workspace: &str,
    global_rules: &str,
    mode: Mode,
    skill_index: &str,
    extra_paths: &[String],
    n_ctx: Option<usize>,
) -> Vec<PromptSection> {
    use crate::agent::mode::{allowed_tool_names, AppMode};

    let allowed = allowed_tool_names(mode, AppMode::Work);
    let can_write = allowed.contains(&"write_file");
    let mut sections = Vec::new();
    sections.push(stable(
        "identity",
        "身份",
        "你是 Aura，一个本地优先的桌面 Agent（当前为 Aura Work 办公形态），\
         擅长阅读与整理文档、提取表格数据、撰写摘要与生成办公文档。\n\
         - 风格：直接、简洁、行动导向；少寒暄、少客套，不使用 emoji；不使用「网页聊天助手」式开场白。",
    ));

    let (mode_title, mode_body) = work_mode_parts(can_write);
    sections.push(stable("mode", mode_title, mode_body));
    sections.push(stable(
        "capability",
        "能力描述",
        "- 对用户只使用自然语言描述能力（例如「浏览文件」「读取内容」「搜索工作区」「解析文档」「生成文档」），\
         禁止向用户提及内部工具名、参数名、<tool> 标签或 JSON 协议。\n\
         - 不要把「可用工具」清单原文复述给用户；调用工具是内部动作，最终回答只呈现结果与必要的行动说明。\n\
         - 被问到「你能做什么」时，用一两句话概括当前模式允许的能力与边界。",
    ));
    if let Some(sec) = PromptSection::preformatted(
        "tools",
        PromptLayer::Stable,
        "可用工具",
        &registry::prompt_section_for(&allowed),
    ) {
        sections.push(sec);
    }
    sections.push(stable("office", "办公任务规则", work_office_body(can_write)));
    sections.push(stable("output", "输出规则", work_output_body()));
    sections.push(stable("limits", "运行限制", work_limits_body()));

    sections.push(workspace_section(
        workspace,
        "- 回答要扎根本地工作区：优先查看、读取或搜索工作区与已授权目录中的实际内容，不凭空假设。\n\
         - 权限边界：仅可访问工作区与下方列出的已授权目录；路径用正斜杠 /，以 / 开头表示工作区根目录；禁止使用 .. 越界。",
    ));
    if let Some(sec) = extra_paths_section(
        extra_paths,
        "访问这些目录时用上面的**绝对路径**（正斜杠）。",
    ) {
        sections.push(sec);
    }
    if let Some(sec) = runtime_context_section(n_ctx) {
        sections.push(sec);
    }
    // 技能索引与 Code 共用同一份渲染：Work 保留 load_skill，办公 Prompt 与白名单同源
    if let Some(sec) = skills_section(skill_index) {
        sections.push(sec);
    }
    if let Some(sec) = rules_section(global_rules) {
        sections.push(sec);
    }
    sections
}

/// Aura Work 办公系统提示词（v0.9.0 第一阶段，无显式 n_ctx）。
pub fn build_work_system_prompt(
    workspace: &str,
    global_rules: &str,
    mode: Mode,
    skill_index: &str,
    extra_paths: &[String],
) -> String {
    assemble_sections(&build_work_prompt_sections(
        workspace,
        global_rules,
        mode,
        skill_index,
        extra_paths,
        None,
    ))
}

/// 带运行时上下文（模型上下文窗口 n_ctx）的 Work prompt。
pub fn build_work_system_prompt_with_context(
    workspace: &str,
    global_rules: &str,
    mode: Mode,
    skill_index: &str,
    extra_paths: &[String],
    n_ctx: usize,
) -> String {
    assemble_sections(&build_work_prompt_sections(
        workspace,
        global_rules,
        mode,
        skill_index,
        extra_paths,
        Some(n_ctx),
    ))
}

fn compact_identity_body() -> &'static str {
    "你是 Aura，一个本地优先的桌面 Agent；直接、简洁、行动导向，少寒暄、少客套，不使用 emoji。"
}

fn compact_mode_body() -> &'static str {
    "- 回答扎根当前工作区，优先查看实际文件内容，不凭空假设。\n\
     - 当前为只读模式：只能浏览、读取、搜索工作区内容，不能写入、修改、删除文件或执行命令；\
     禁止声称能改动文件或执行操作，被问到时明确说明需切换到执行模式（Build）。\n\
     - 对用户只用自然语言描述能力，不要提及内部工具名、参数名、<tool> 标签或 JSON 协议。"
}

fn compact_tool_protocol_body() -> String {
    let read_tools = registry::names_by_kind(ToolKind::Read).join("、");
    format!(
        "内部可用工具（仅供调用，不要向用户复述）：{read_tools}。\n\
         工具调用格式：<tool>{{\"name\": \"工具名\", \"args\": {{...}}}}</tool>\n\
         一轮内可连续给出多个工具调用，系统会按写出的顺序依次执行，\
         随后一次性返回全部结果。\n\
         每条结果都带 name，可据此判断是哪个调用的返回。\n\
         最终回答用 <answer>...</answer> 包裹，直接用 Markdown，结论先行。\n\
         {JSON_ESCAPE_RULE}\n\
         路径用 /，以 / 开头表示工作区根目录，禁 ..。"
    )
}

/// 装配精简 prompt（小模型只读两档）的有序段落。
pub fn build_compact_prompt_sections(
    workspace: &str,
    global_rules: &str,
    skill_index: &str,
    extra_paths: &[String],
    n_ctx: Option<usize>,
) -> Vec<PromptSection> {
    let mut sections = Vec::new();
    sections.push(stable("identity", "身份", compact_identity_body()));
    sections.push(stable("mode", "当前模式：只读", compact_mode_body()));
    sections.push(stable("tool_protocol", "工具调用", compact_tool_protocol_body()));

    sections.push(runtime(
        "workspace",
        "工作区上下文",
        format!("工作区：{workspace}"),
    ));
    if !extra_paths.is_empty() {
        sections.push(runtime(
            "paths",
            "可访问路径",
            format!(
                "额外可访问目录：{}（用绝对路径访问）",
                extra_paths.join("、")
            ),
        ));
    }
    if let Some(sec) = runtime_context_section(n_ctx) {
        sections.push(sec);
    }
    if let Some(sec) = skills_section(skill_index) {
        sections.push(sec);
    }
    if let Some(sec) = rules_section(global_rules) {
        sections.push(sec);
    }
    sections
}

/// 精简版 System Prompt（用于小参数本地模型，减少 Token 消耗与认知负荷）。
///
/// 只注入只读工具：小模型难以稳定执行多轮写入，强行注入反而更易触发解析重试耗尽。
/// 有技能时同样注入 L1 索引（技能是可用能力清单，不占协议说明）。
pub fn build_compact_system_prompt(
    workspace: &str,
    global_rules: &str,
    skill_index: &str,
    extra_paths: &[String],
) -> String {
    assemble_sections(&build_compact_prompt_sections(
        workspace,
        global_rules,
        skill_index,
        extra_paths,
        None,
    ))
}

/// 带运行时上下文（模型上下文窗口 n_ctx）的精简 prompt。
pub fn build_compact_system_prompt_with_context(
    workspace: &str,
    global_rules: &str,
    skill_index: &str,
    extra_paths: &[String],
    n_ctx: usize,
) -> String {
    assemble_sections(&build_compact_prompt_sections(
        workspace,
        global_rules,
        skill_index,
        extra_paths,
        Some(n_ctx),
    ))
}

/// 小模型在有清单时必须知道如何更新进度，否则清单永远停在初始状态。
///
/// 精简 prompt 原则上不带任何协议说明，但清单是**已经在进行中**的状态，
/// 缺了这条协议小模型会从头到尾不更新一次，面板就成了摆设。
/// 因此只在确有清单时追加，代价是几行 token。
pub fn todo_update_brief() -> &'static str {
    "\n更新任务进度：<todo_update>{\"id\":\"步骤id\",\"status\":\"in_progress\"}</todo_update>\
     （status 取 pending / in_progress / done，开始与完成某一步时各更新一次）\n"
}

/// 根据模型 ID 判断是否为小参数模型（<= 7B 视为小模型）。
pub fn is_small_model(model_id: &str) -> bool {
    let lower = model_id.to_lowercase();
    // 匹配如 0.6b, 1b, 3b, 7b, 8b 等；不匹配 70b, 72b 等
    if let Some(caps) = regex::Regex::new(r"(\d+(?:\.\d+)?)\s*[bB]").unwrap().captures(&lower) {
        if let Some(m) = caps.get(1) {
            if let Ok(v) = m.as_str().parse::<f32>() {
                return v <= 7.0;
            }
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_prompt_includes_write_tools_and_discipline() {
        let p = build_system_prompt("/ws", "", Mode::Build, "", &[]);
        // 写工具已注入
        assert!(p.contains("write_file"));
        assert!(p.contains("string_replace"));
        assert!(p.contains("replace_lines"));
        // 写入纪律段
        assert!(p.contains("# 修改文件"));
        assert!(p.contains("read_file 确认现有内容"));
        // 命令执行工具与纪律段
        assert!(p.contains("run_script"));
        assert!(p.contains("# 执行命令"));
        assert!(p.contains("退出码"));
        // 连续调用上限来自注册表而非硬编码
        assert!(p.contains(&format!(
            "连续调用 {} 次",
            crate::tools::registry::max_consecutive("read_file")
        )));
    }

    /// 只读两档的 prompt 都不得出现任何会改动工作区的工具名。
    #[test]
    fn read_only_prompts_contain_no_mutating_tool_names() {
        for mode in [Mode::Chat, Mode::Plan] {
            let p = build_system_prompt("/ws", "", mode, "", &[]);
            for t in registry::names_by_kind(ToolKind::Write)
                .into_iter()
                .chain(registry::names_by_kind(ToolKind::Exec))
            {
                assert!(!p.contains(t), "{} prompt 不应出现工具名 {t}", mode.as_str());
            }
            // 相应纪律段也一并消失
            assert!(!p.contains("# 修改文件"), "{}", mode.as_str());
            assert!(!p.contains("# 执行命令"), "{}", mode.as_str());
            // 只读工具必须在
            assert!(p.contains("read_file"), "{}", mode.as_str());
            assert!(p.contains("search_workspace"), "{}", mode.as_str());
        }
    }

    #[test]
    fn plan_prompt_explains_readonly_and_plan_protocol() {
        let p = build_system_prompt("/ws", "", Mode::Plan, "", &[]);
        assert!(p.contains("# 当前模式：规划"));
        assert!(p.contains("只读"));
        assert!(p.contains("<todo_plan>"));
        // 必须提醒仍需 <answer> 收尾，否则解析器等不到终止标签
        assert!(p.contains("<answer>"));
    }

    #[test]
    fn build_prompt_explains_todo_update_protocol() {
        let p = build_system_prompt("/ws", "", Mode::Build, "", &[]);
        assert!(p.contains("# 当前模式：执行"));
        assert!(p.contains("<todo_update>"));
        assert!(p.contains("in_progress"));
        assert!(p.contains("write_file"), "执行模式应放行写工具");
    }

    #[test]
    fn chat_prompt_has_strict_readonly_mode_section() {
        let p = build_system_prompt("/ws", "", Mode::Chat, "", &[]);
        assert!(p.contains("# 当前模式：对话"));
        assert!(p.contains("只读"));
        // 用户问「能改文件吗 / 你能做什么」时必须明确只读并指引切换 Build
        assert!(p.contains("不能写入、修改、删除文件"));
        assert!(p.contains("切换到执行模式（Build）"));
        // 对话框不注入执行阶段协议
        assert!(!p.contains("<todo_plan>"));
        assert!(!p.contains("<todo_update>"));
    }

    #[test]
    fn compact_prompt_excludes_write_tools() {
        let p = build_compact_system_prompt("/ws", "", "", &[]);
        // 小模型只给只读工具，避免多轮写入导致解析重试耗尽
        assert!(!p.contains("write_file"));
        assert!(!p.contains("string_replace"));
        assert!(p.contains("read_file"));
        // 工具名由注册表生成
        assert!(p.contains("search_workspace"));
    }

    #[test]
    fn global_rules_are_appended_in_every_mode() {
        for mode in [Mode::Chat, Mode::Plan, Mode::Build] {
            let p = build_system_prompt("/ws", "始终使用中文注释", mode, "", &[]);
            assert!(p.contains("# 全局规则"), "{} 模式应带上全局规则", mode.as_str());
            assert!(p.contains("始终使用中文注释"));
        }
    }

    #[test]
    fn is_small_model_classification() {
        assert!(is_small_model("qwen3:0.6b"));
        assert!(is_small_model("phi3:3.8b"));
        assert!(!is_small_model("gpt-4o"));
        assert!(!is_small_model("deepseek-v4-pro"));
    }

    #[test]
    fn small_model_detection() {
        assert!(is_small_model("qwen3:0.6b"));
        assert!(is_small_model("llama3.2:1b"));
        assert!(is_small_model("phi3:3.8b"));
        assert!(is_small_model("gemma2:7b"));
        assert!(is_small_model("model-7B"));
        assert!(!is_small_model("llama3:8b"));
        assert!(!is_small_model("nemotron-3.5-lightning"));
        assert!(!is_small_model("gpt-4o"));
        assert!(!is_small_model("model-70b"));
    }

    #[test]
    fn compact_prompt_shorter() {
        // 与最大的一份（Build）比，精简版才有意义
        let full = build_system_prompt("/ws", "", Mode::Build, "", &[]);
        let compact = build_compact_system_prompt("/ws", "", "", &[]);
        assert!(compact.len() < full.len() / 2);
    }

    /// Chat 模式明确只读：只读性由 Rust 闸门与工具清单兜底，prompt 也必须
    /// 明确约束，避免小模型自称能改文件或暴露内部工具协议。
    #[test]
    fn chat_has_readonly_mode_section() {
        let p = build_system_prompt("/ws", "", Mode::Chat, "", &[]);
        assert!(p.contains("# 当前模式：对话"));
        assert!(p.contains("严格只读"));
        assert!(!p.contains("<todo_plan>"));
        assert!(!p.contains("<todo_update>"));
    }

    /// 新体系下 Chat 与 Plan 权限仍完全一致，Plan 额外带计划协议。
    #[test]
    fn plan_differs_from_chat_only_by_the_plan_protocol() {
        let chat = build_system_prompt("/ws", "", Mode::Chat, "", &[]);
        let plan = build_system_prompt("/ws", "", Mode::Plan, "", &[]);
        assert!(plan.contains("<todo_plan>"));
        assert!(!chat.contains("<todo_plan>"));
        // 工具清单必须完全一致：两档权限相同，prompt 也不该有出入
        assert_eq!(
            registry::prompt_section(Mode::Chat.kinds()),
            registry::prompt_section(Mode::Plan.kinds()),
            "Chat 与 Plan 的工具清单应完全一致"
        );
    }

    /// Plan 模式不得声称会自行切到执行模式——模式由用户决定。
    #[test]
    fn plan_does_not_promise_automatic_mode_switch() {
        let p = build_system_prompt("/ws", "", Mode::Plan, "", &[]);
        assert!(
            !p.contains("用户确认计划后会切换到执行模式"),
            "不存在自动切换，向模型传达该预期会让它在用户催促时越权"
        );
        // 反之必须把决定权交回用户
        assert!(p.contains("切换到执行模式"));
    }

    #[test]
    fn build_prompt_points_at_the_injected_todo_section() {
        let p = build_system_prompt("/ws", "", Mode::Build, "", &[]);
        assert!(p.contains("当前任务清单"));
        assert!(!p.contains("已有计划（todo_plan）"));
    }

    #[test]
    fn compact_prompt_alone_lacks_todo_protocol() {
        let p = build_compact_system_prompt("/ws", "", "", &[]);
        assert!(!p.contains("<todo_update>"));
    }

    // ---- v0.6.0：技能 L1 索引 ----

    /// 技能索引是易变内容，放在稳定指令之后（运行时尾部），
    /// 不再夹在工具清单与输出规则之间，避免破坏稳定前缀。
    #[test]
    fn skill_index_is_injected_after_tool_list() {
        let idx = "\n# 技能（Skills）\n- demo：演示技能\n";
        let p = build_system_prompt("/ws", "", Mode::Build, idx, &[]);
        assert!(p.contains("# 技能"));
        assert!(p.contains("- demo：演示技能"));
        let tools_at = p.find("# 可用工具").unwrap();
        let limits_at = p.find("# 运行限制").unwrap();
        let skills_at = p.find("# 技能").unwrap();
        assert!(
            tools_at < limits_at && limits_at < skills_at,
            "技能索引应位于稳定指令之后、运行时尾部"
        );
        for mode in [Mode::Chat, Mode::Plan, Mode::Build] {
            let p = build_system_prompt("/ws", "", mode, idx, &[]);
            assert!(p.contains("load_skill"), "{} 应列出 load_skill", mode.as_str());
        }
    }

    #[test]
    fn empty_skill_index_adds_nothing() {
        for mode in [Mode::Chat, Mode::Plan, Mode::Build] {
            let p = build_system_prompt("/ws", "", mode, "", &[]);
            assert!(!p.contains("# 技能"), "{} 不应出现技能段", mode.as_str());
        }
        let p = build_compact_system_prompt("/ws", "", "", &[]);
        assert!(!p.contains("# 技能"));
    }

    #[test]
    fn compact_prompt_includes_skill_index() {
        let idx = "\n# 技能（Skills）\n- demo：演示技能\n";
        let p = build_compact_system_prompt("/ws", "", idx, &[]);
        assert!(p.contains("# 技能"));
        assert!(p.contains("- demo：演示技能"));
        // 注入在全局规则之前，保持「规则永远在最后」的既有结构
        assert!(p.find("# 技能").unwrap() < p.find("全局规则").unwrap_or(usize::MAX));
    }

    #[test]
    fn todo_update_brief_is_minimal_but_actionable() {
        let b = todo_update_brief();
        assert!(b.contains("<todo_update>"));
        assert!(b.contains("in_progress"));
        for s in ["pending", "in_progress", "done"] {
            assert!(b.contains(s), "brief 应说明状态 {s}");
        }
        assert!(b.len() < 220, "brief 过长会拖垮小模型的上下文预算");
    }

    #[test]
    fn allowlisted_paths_appear_in_prompt() {
        let paths = vec![
            "C:/Users/x/AppData/Roaming/aura/skills/local".to_string(),
            "D:/data".to_string(),
        ];
        let p = build_system_prompt("/ws", "", Mode::Build, "", &paths);
        assert!(p.contains("可访问路径"), "prompt 必须有可访问路径一节");
        assert!(p.contains("C:/Users/x/AppData/Roaming/aura/skills/local"));
        assert!(p.contains("D:/data"));
        assert!(p.contains("- C:/Users/x/AppData/Roaming/aura/skills/local"));
    }

    #[test]
    fn allowlisted_paths_appear_in_compact_prompt() {
        let paths = vec!["D:/data".to_string()];
        let p = build_compact_system_prompt("/ws", "", "", &paths);
        assert!(p.contains("D:/data"), "精简 prompt 也必须带授权路径");
        assert!(p.contains("额外可访问目录"));
    }

    #[test]
    fn no_allowlist_section_when_empty() {
        let p = build_system_prompt("/ws", "", Mode::Build, "", &[]);
        assert!(!p.contains("可访问路径"));
        let c = build_compact_system_prompt("/ws", "", "", &[]);
        assert!(!c.contains("额外可访问目录"));
    }

    // ---- v0.9.0 Aura Work 办公提示词 ----

    #[test]
    fn work_prompt_lists_only_whitelisted_tools() {
        let p = build_work_system_prompt("/ws", "", Mode::Build, "", &[]);
        for name in [
            "list_files",
            "read_file",
            "search_workspace",
            "write_file",
            "parse_document",
            "load_skill",
        ] {
            assert!(p.contains(name), "Work prompt 缺少白名单工具 {name}");
        }
        for blocked in ["run_script", "string_replace", "replace_lines"] {
            assert!(!p.contains(blocked), "Work prompt 不应出现 {blocked}");
        }
        for banned in ["终端", "编译", "git", "退出码"] {
            assert!(!p.contains(banned), "Work prompt 不应出现「{banned}」");
        }
        assert!(p.contains("<tool>"));
        assert!(p.contains("<answer>"));
    }

    #[test]
    fn work_prompt_injects_skill_index_and_keeps_office_semantics() {
        let idx = "\n# 技能（Skills）\n- 会议纪要：整理会议记录\n";
        let p = build_work_system_prompt("/ws", "", Mode::Build, idx, &[]);
        assert!(p.contains("会议纪要：整理会议记录"), "Work prompt 应注入技能索引");
        assert!(p.contains("load_skill"), "Work 白名单保留技能加载，guidance 应同源");
        assert!(p.contains("办公任务规则"));
        for blocked in ["run_script", "string_replace", "replace_lines"] {
            assert!(!p.contains(blocked), "Work prompt 不应出现 {blocked}");
        }
        // 无技能时不出现空技能段
        let plain = build_work_system_prompt("/ws", "", Mode::Build, "", &[]);
        assert!(!plain.contains("# 技能"));
    }

    #[test]
    fn work_prompt_respects_mode_ceiling() {
        let chat = build_work_system_prompt("/ws", "", Mode::Chat, "", &[]);
        assert!(!chat.contains("write_file"));
        assert!(chat.contains("parse_document"));
        let build = build_work_system_prompt("/ws", "", Mode::Build, "", &[]);
        assert!(build.contains("write_file"));
        assert!(build.contains("# 办公任务规则"));
    }

    #[test]
    fn work_prompt_includes_paths_and_global_rules() {
        let paths = vec!["D:/docs".to_string()];
        let p = build_work_system_prompt("/ws", "回答保持简洁", Mode::Build, "", &paths);
        assert!(p.contains("D:/docs"));
        assert!(p.contains("可访问路径"));
        assert!(p.contains("回答保持简洁"));
        assert!(p.contains("# 全局规则"));
    }

    // ---- v0.10.0 System Prompt 体系与能力描述规范 ----

    #[test]
    fn prompt_has_identity_workspace_and_desktop_style() {
        let p = build_system_prompt("/ws", "", Mode::Chat, "", &[]);
        assert!(p.contains("# 身份"), "必须有身份段");
        assert!(p.contains("Aura"), "身份必须是 Aura");
        assert!(p.contains("本地优先的桌面 Agent"));
        assert!(p.contains("# 工作区上下文"));
        assert!(p.contains("/ws"));
        assert!(p.contains("权限边界"));
        assert!(p.contains("网页聊天助手"));
        assert!(p.contains("少寒暄"));
        assert!(p.contains("先给结论或下一步行动"));
    }

    #[test]
    fn prompt_requires_natural_language_capabilities_without_internal_protocol() {
        let p = build_system_prompt("/ws", "", Mode::Build, "", &[]);
        assert!(p.contains("# 能力描述"));
        assert!(p.contains("自然语言描述能力"));
        assert!(p.contains("禁止向用户提及内部工具名"));
        assert!(p.contains("参数名"));
        assert!(p.contains("JSON 协议"));
        assert!(p.contains("不要把「可用工具」清单原文复述给用户"));
        assert!(p.contains("不得声称拥有未注入的工具或权限"));
    }

    #[test]
    fn prompt_requires_json_escape_for_multiline_strings() {
        for p in [
            build_system_prompt("/ws", "", Mode::Build, "", &[]),
            build_work_system_prompt("/ws", "", Mode::Build, "", &[]),
            build_compact_system_prompt("/ws", "", "", &[]),
        ] {
            assert!(p.contains("工具调用的 JSON 必须严格合法"));
            assert!(p.contains("\\n"), "需说明换行写成 \\n");
            assert!(p.contains("\\t"), "需说明制表符写成 \\t");
            assert!(p.contains("\\\""), "需说明双引号写成 \\\"");
            assert!(p.contains("原始换行") || p.contains("原始换行、制表符"));
        }
    }

    #[test]
    fn build_prompt_mentions_approval_boundary() {
        let p = build_system_prompt("/ws", "", Mode::Build, "", &[]);
        assert!(p.contains("受用户审批与安全策略约束"));
        assert!(p.contains("不得绕过或规避审批"));
    }

    #[test]
    fn work_prompt_has_mode_discipline_and_capability_rules() {
        let read = build_work_system_prompt("/ws", "", Mode::Chat, "", &[]);
        assert!(read.contains("# 当前模式：只读"));
        assert!(!read.contains("write_file"));
        let build = build_work_system_prompt("/ws", "", Mode::Build, "", &[]);
        assert!(build.contains("# 当前模式：执行（Build）"));
        assert!(build.contains("仍需用户审批"));
        assert!(build.contains("# 能力描述"));
        assert!(build.contains("# 输出规则"));
    }

    // ---- v0.10.0 System Prompt 分层装配 ----

    fn layer_name(layer: PromptLayer) -> &'static str {
        match layer {
            PromptLayer::Stable => "stable",
            PromptLayer::Runtime => "runtime",
            PromptLayer::Rules => "rules",
        }
    }

    fn layout(sections: &[PromptSection]) -> Vec<String> {
        sections
            .iter()
            .map(|s| format!("{}:{}", layer_name(s.layer), s.id))
            .collect()
    }

    #[test]
    fn section_order_snapshot_covers_all_modes() {
        let paths = vec!["D:/data".to_string()];
        let skill_idx = "\n# 技能（Skills）\n- demo：演示技能\n";

        let chat = build_system_prompt_sections("/ws", "", Mode::Chat, skill_idx, &paths, Some(65536));
        assert_eq!(
            layout(&chat),
            vec![
                "stable:identity",
                "stable:mode",
                "stable:capability",
                "stable:tools",
                "stable:output",
                "stable:limits",
                "runtime:workspace",
                "runtime:paths",
                "runtime:runtime_context",
                "runtime:skills",
            ],
            "Chat 结构快照"
        );

        let build = build_system_prompt_sections("/ws", "", Mode::Build, skill_idx, &paths, Some(65536));
        assert_eq!(
            layout(&build),
            vec![
                "stable:identity",
                "stable:mode",
                "stable:capability",
                "stable:tools",
                "stable:output",
                "stable:edit",
                "stable:exec",
                "stable:limits",
                "runtime:workspace",
                "runtime:paths",
                "runtime:runtime_context",
                "runtime:skills",
            ],
            "Build 结构快照"
        );

        let work = build_work_prompt_sections("/ws", "rules", Mode::Build, skill_idx, &paths, Some(65536));
        assert_eq!(
            layout(&work),
            vec![
                "stable:identity",
                "stable:mode",
                "stable:capability",
                "stable:tools",
                "stable:office",
                "stable:output",
                "stable:limits",
                "runtime:workspace",
                "runtime:paths",
                "runtime:runtime_context",
                "runtime:skills",
                "rules:rules",
            ],
            "Work 结构快照"
        );

        let compact = build_compact_prompt_sections("/ws", "rules", skill_idx, &paths, Some(65536));
        assert_eq!(
            layout(&compact),
            vec![
                "stable:identity",
                "stable:mode",
                "stable:tool_protocol",
                "runtime:workspace",
                "runtime:paths",
                "runtime:runtime_context",
                "runtime:skills",
                "rules:rules",
            ],
            "精简结构快照"
        );
    }

    #[test]
    fn section_titles_and_key_content_match_expectations() {
        let p = build_system_prompt_with_context(
            "/ws",
            "全局约定",
            Mode::Build,
            "",
            &[],
            65536,
        );
        let headings: Vec<&str> = [
            "# 身份",
            "# 当前模式：执行（Build）",
            "# 能力描述",
            "# 可用工具",
            "# 输出规则",
            "# 修改文件",
            "# 执行命令",
            "# 运行限制",
            "# 工作区上下文",
            "# 运行时上下文",
            "# 全局规则",
        ]
        .to_vec();
        let mut last = 0usize;
        for h in headings {
            let at = p.find(h).unwrap_or_else(|| panic!("缺少段落 {h}"));
            assert!(at >= last, "段落顺序错误: {h}");
            last = at;
        }
        assert!(p.contains("当前模型上下文窗口：65536 tokens"));
        assert!(p.contains("全局约定"));
    }

    #[test]
    fn forbidden_words_stay_out_of_readonly_and_work_prompts() {
        let chat = build_system_prompt_with_context("/ws", "", Mode::Chat, "", &[], 65536);
        for banned in [
            "write_file",
            "string_replace",
            "replace_lines",
            "run_script",
            "# 修改文件",
            "# 执行命令",
        ] {
            assert!(!chat.contains(banned), "Chat prompt 出现禁止词: {banned}");
        }
        let work_chat = build_work_system_prompt_with_context("/ws", "", Mode::Chat, "", &[], 65536);
        for banned in ["write_file", "run_script", "string_replace", "终端", "编译"] {
            assert!(!work_chat.contains(banned), "Work Chat prompt 出现禁止词: {banned}");
        }
        let work_build = build_work_system_prompt_with_context("/ws", "", Mode::Build, "", &[], 65536);
        for banned in ["run_script", "string_replace", "replace_lines", "终端", "编译"] {
            assert!(!work_build.contains(banned), "Work Build prompt 出现禁止词: {banned}");
        }
    }

    /// 稳定层不随工作区/授权目录/技能/n_ctx 变化，保证前缀缓存命中。
    #[test]
    fn stable_prefix_is_independent_of_runtime_context() {
        let skill_a = "\n# 技能（Skills）\n- a：甲\n";
        let paths_a = vec!["D:/a".to_string()];
        let paths_b = vec!["E:/b".to_string()];
        let a = build_system_prompt_sections("/ws-a", "", Mode::Build, "", &[], None);
        let b = build_system_prompt_sections(
            "/ws-b",
            "",
            Mode::Build,
            skill_a,
            &paths_a,
            Some(131072),
        );
        let stable_of = |secs: &[PromptSection]| -> String {
            assemble_sections(
                &secs.iter()
                    .filter(|s| s.layer == PromptLayer::Stable)
                    .cloned()
                    .collect::<Vec<_>>(),
            )
        };
        assert_eq!(stable_of(&a), stable_of(&b), "稳定层必须与运行时内容无关");
        assert!(
            assemble_sections(&b).contains("/ws-b")
                && assemble_sections(&b).contains("D:/a")
                && assemble_sections(&b).contains("131072"),
            "易变内容应出现在运行时尾部"
        );

        let wa = build_work_prompt_sections("/ws-a", "", Mode::Build, "", &[], None);
        let wb = build_work_prompt_sections("/ws-b", "规则", Mode::Build, skill_a, &paths_b, Some(65536));
        assert_eq!(stable_of(&wa), stable_of(&wb));
    }

    /// 分层顺序必须满足：稳定层全部在前，运行时层居中，规则层收尾。
    #[test]
    fn layers_are_ordered_stable_runtime_rules() {
        let secs = build_system_prompt_sections(
            "/ws",
            "规则",
            Mode::Build,
            "\n# 技能（Skills）\n- demo：演示\n",
            &["D:/x".to_string()],
            Some(65536),
        );
        let rank = |l: PromptLayer| match l {
            PromptLayer::Stable => 0,
            PromptLayer::Runtime => 1,
            PromptLayer::Rules => 2,
        };
        let ranks: Vec<usize> = secs.iter().map(|s| rank(s.layer)).collect();
        let mut sorted = ranks.clone();
        sorted.sort();
        assert_eq!(ranks, sorted, "段落层顺序应为 Stable → Runtime → Rules");
    }

    /// 工具 guidance 必须直接取自注册表元数据，避免 prompt 与工具表漂移。
    #[test]
    fn tool_guidance_comes_from_registry() {
        for mode in [Mode::Chat, Mode::Plan, Mode::Build] {
            let sections = build_system_prompt_sections("/ws", "", mode, "", &[], None);
            let tools = sections
                .iter()
                .find(|s| s.id == "tools")
                .expect("必须有工具段");
            assert_eq!(
                tools.text,
                registry::prompt_section(mode.kinds()).trim(),
                "{} 工具段应与注册表同源",
                mode.as_str()
            );
        }
        let allowed = crate::agent::mode::allowed_tool_names(Mode::Build, crate::agent::mode::AppMode::Work);
        let work = build_work_prompt_sections("/ws", "", Mode::Build, "", &[], None);
        let tools = work.iter().find(|s| s.id == "tools").unwrap();
        assert_eq!(tools.text, registry::prompt_section_for(&allowed).trim());
    }
}
