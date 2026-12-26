//! 工具输入校验与有限修复。
//!
//! 模型给出的工具参数常常只差一层壳：数字被写成字符串、对象/数组被序列化成
//! 字符串、可选字段塞了 `null` 或空对象占位、带上了多余的字段。这里在工具
//! 执行前集中按 `tools/registry.rs` 的 `input_schema` 做有限修复与校验：
//!
//! - 只修 schema 明确支持的情况，未知/歧义一律保持原样；
//! - 校验失败返回带**字段路径 + 期望类型**的可操作错误，回填给模型重试；
//! - 纯函数，不依赖外部状态。

use serde_json::{Map, Number, Value};

/// 嵌套修复的最大深度：防止递归 schema 把调用栈打穿。
const MAX_DEPTH: usize = 6;

/// 明确别名：模型常把 `cwd` 写进 `workdir` 类参数。
/// 仅当 schema 声明了目标字段、且未声明源字段时才重命名。
const FIELD_ALIASES: &[(&str, &str)] = &[("cwd", "workdir")];

/// 按工具名查有效 schema（MCP 用服务器 schema，内置工具用内置 schema），
/// 做有限修复并校验。没有 schema 的工具原样放行。
pub fn check_tool_args(name: &str, args: Value) -> Result<Value, String> {
    match crate::tools::registry::input_schema_for(name) {
        Some(schema) => repair_tool_args(&schema, args),
        None => Ok(args),
    }
}

/// 修复工具参数并校验。返回值要么是修复后且通过校验的参数，要么是可直接
/// 回填给模型重试的错误（包含字段路径、期望类型与期望签名）。
pub fn repair_tool_args(schema: &Value, value: Value) -> Result<Value, String> {
    let repaired = repair_value(schema, value, schema, 0);
    match validate_tool_args(schema, &repaired) {
        Ok(()) => Ok(repaired),
        Err(detail) => Err(format!(
            "参数无效：{}；期望签名：{}",
            detail,
            describe_schema(schema, schema)
        )),
    }
}

/// 按 JSON Schema 校验参数，失败时返回可读错误（字段路径 + 期望类型）。
pub fn validate_tool_args(schema: &Value, value: &Value) -> Result<(), String> {
    validate_at(schema, schema, value, "")
}

fn repair_value(schema: &Value, value: Value, root: &Value, depth: usize) -> Value {
    if depth > MAX_DEPTH || !schema.is_object() {
        return value;
    }
    let schema = resolve_schema(schema, root);

    // 组合 schema 可能接受多种形态，无法确定意图时不改。
    if schema.get("allOf").is_some() {
        return value;
    }
    if schema.get("type").is_none() {
        if schema.get("anyOf").is_some() && schema.get("oneOf").is_some() {
            return value;
        }
        let branches = schema
            .get("anyOf")
            .or_else(|| schema.get("oneOf"))
            .and_then(Value::as_array);
        if let Some(branches) = branches {
            // 已满足任一分支（含 null 分支）就不动
            if validate_at(schema, root, &value, "").is_ok() {
                return value;
            }
            // 仅当恰好一个分支能把值修成该分支合法形态时才采纳，
            // 多个分支都可修（如 number | integer）视为歧义，保持原样。
            let mut repaired: Option<Value> = None;
            let mut hits = 0usize;
            for branch in branches {
                let candidate = repair_value(branch, value.clone(), root, depth + 1);
                if candidate != value && validate_at(branch, root, &candidate, "").is_ok() {
                    hits += 1;
                    repaired = Some(candidate);
                }
            }
            return if hits == 1 {
                repaired.unwrap_or(value)
            } else {
                value
            };
        }
        return value;
    }

    let types = schema_types(schema);
    if value.is_null() {
        return value;
    }
    let non_null: Vec<&str> = types
        .iter()
        .filter(|t| **t != "null")
        .copied()
        .collect();
    if non_null.len() != 1 {
        return value;
    }

    match non_null[0] {
        "integer" => coerce_number(value, true),
        "number" => coerce_number(value, false),
        "boolean" => coerce_boolean(value),
        "object" => repair_object(value, schema, root, depth),
        "array" => repair_array(value, schema, root, depth),
        _ => value,
    }
}

fn schema_types(schema: &Value) -> Vec<&str> {
    match schema.get("type") {
        Some(Value::String(s)) => vec![s.as_str()],
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(Value::as_str)
            .collect(),
        _ => Vec::new(),
    }
}

fn resolve_schema<'a>(schema: &'a Value, root: &'a Value) -> &'a Value {
    let mut current = schema;
    for _ in 0..8 {
        let Some(reference) = current.get("$ref").and_then(Value::as_str) else {
            break;
        };
        match lookup_ref(root, reference) {
            Some(next) => current = next,
            None => break,
        }
    }
    current
}

fn lookup_ref<'a>(root: &'a Value, reference: &str) -> Option<&'a Value> {
    let rest = reference.strip_prefix("#/")?;
    let mut current = root;
    for segment in rest.split('/') {
        let key = segment.replace("~1", "/").replace("~0", "~");
        current = if let Some(items) = current.as_array() {
            items.get(key.parse::<usize>().ok()?)?
        } else {
            current.get(&key)?
        };
    }
    Some(current)
}

fn coerce_number(value: Value, integer: bool) -> Value {
    match value {
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                return Value::String(s);
            }
            if integer {
                let Ok(parsed) = trimmed.parse::<f64>() else {
                    return Value::String(s);
                };
                // 超大整数在 JSON 中会被转成浮点丢精度，超过安全整数范围不改。
                if !parsed.is_finite()
                    || parsed.fract() != 0.0
                    || parsed.abs() > 9_007_199_254_740_991.0
                {
                    return Value::String(s);
                }
                Value::Number(Number::from(parsed as i64))
            } else {
                let Ok(parsed) = trimmed.parse::<f64>() else {
                    return Value::String(s);
                };
                if !parsed.is_finite() {
                    return Value::String(s);
                }
                match Number::from_f64(parsed) {
                    Some(n) => Value::Number(n),
                    None => Value::String(s),
                }
            }
        }
        other => other,
    }
}

fn coerce_boolean(value: Value) -> Value {
    match value {
        Value::String(s) => match s.trim() {
            "true" => Value::Bool(true),
            "false" => Value::Bool(false),
            _ => Value::String(s),
        },
        other => other,
    }
}

fn parse_json_container(text: &str, want_object: bool) -> Option<Value> {
    let mut s = text.trim();
    if let Some(rest) = s.strip_prefix("```") {
        let rest = rest.strip_prefix("json").unwrap_or(rest);
        let rest = rest.trim_start_matches(['\n', '\r']);
        s = match rest.rfind("```") {
            Some(end) => rest[..end].trim_end(),
            None => rest,
        };
    }
    let parsed: Value = serde_json::from_str(s).ok()?;
    if (want_object && parsed.is_object()) || (!want_object && parsed.is_array()) {
        Some(parsed)
    } else {
        None
    }
}

fn repair_object(value: Value, schema: &Value, root: &Value, depth: usize) -> Value {
    let value = match value {
        Value::String(s) => parse_json_container(&s, true).unwrap_or(Value::String(s)),
        other => other,
    };
    let mut map = match value {
        Value::Object(map) => map,
        other => return other,
    };

    let pattern = schema.get("patternProperties").is_some();
    let composed = ["allOf", "anyOf", "oneOf"]
        .iter()
        .any(|k| schema.get(k).is_some());
    let props = schema.get("properties").and_then(Value::as_object);
    let required: Vec<&str> = schema
        .get("required")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let all_required_present = required.iter().all(|k| map.contains_key(*k));
    let closed = schema.get("additionalProperties") == Some(&Value::Bool(false))
        && !pattern
        && !composed
        && all_required_present;
    let extra_schema = schema
        .get("additionalProperties")
        .filter(|v| v.is_object());

    // 明确别名：schema 声明了目标字段且未声明源字段时才改名。
    if let Some(props) = props {
        for (from, to) in FIELD_ALIASES {
            if props.contains_key(*to)
                && !props.contains_key(*from)
                && map.contains_key(*from)
                && !map.contains_key(*to)
            {
                if let Some(v) = map.remove(*from) {
                    map.insert((*to).to_string(), v);
                }
            }
        }
    }

    let mut out = Map::new();
    for (key, value) in map {
        if let Some(prop_schema) = props.and_then(|p| p.get(&key)) {
            if !required.contains(&key.as_str())
                && !composed
                && should_drop_placeholder(&value, prop_schema)
            {
                continue;
            }
            let repaired = repair_value(prop_schema, value, root, depth + 1);
            out.insert(key, repaired);
        } else if closed {
            // 闭合对象：必填齐全时静默去掉多余字段
            continue;
        } else if let Some(extra) = extra_schema {
            let repaired = repair_value(extra, value, root, depth + 1);
            out.insert(key, repaired);
        } else {
            out.insert(key, value);
        }
    }
    Value::Object(out)
}

/// 可选字段的 null / 空对象占位：只有裸单类型（可证明拒绝 null/{}）才丢。
fn should_drop_placeholder(value: &Value, prop_schema: &Value) -> bool {
    if !prop_schema.is_object() {
        return false;
    }
    let ty = prop_schema.get("type").and_then(Value::as_str);
    let Some(ty) = ty else {
        return false;
    };
    if ty == "null" {
        return false;
    }
    let uncertain = ["anyOf", "oneOf", "allOf", "enum", "const", "$ref", "nullable"]
        .iter()
        .any(|k| prop_schema.get(k).is_some());
    if uncertain {
        return false;
    }
    match value {
        Value::Null => true,
        Value::Object(map) => map.is_empty() && ty != "object",
        _ => false,
    }
}

fn repair_array(value: Value, schema: &Value, root: &Value, depth: usize) -> Value {
    let value = match value {
        Value::String(s) => parse_json_container(&s, false).unwrap_or(Value::String(s)),
        other => other,
    };
    let items = match value {
        Value::Array(items) => items,
        other => return other,
    };
    let prefix = schema.get("prefixItems").and_then(Value::as_array);
    let legacy_tuple = schema.get("items").and_then(Value::as_array);
    let rest = if prefix.is_some() {
        schema.get("items").filter(|v| v.is_object())
    } else if legacy_tuple.is_some() {
        schema.get("additionalItems").filter(|v| v.is_object())
    } else {
        schema.get("items").filter(|v| v.is_object())
    };
    let out: Vec<Value> = items
        .into_iter()
        .enumerate()
        .map(|(index, item)| {
            let member = if let Some(prefix) = prefix {
                prefix.get(index).filter(|v| v.is_object()).or(rest)
            } else if let Some(tuple) = legacy_tuple {
                tuple.get(index).filter(|v| v.is_object()).or(rest)
            } else {
                rest
            };
            match member {
                Some(schema) => repair_value(schema, item, root, depth + 1),
                None => item,
            }
        })
        .collect();
    Value::Array(out)
}

fn validate_at(schema: &Value, root: &Value, value: &Value, path: &str) -> Result<(), String> {
    if !schema.is_object() {
        return Ok(());
    }
    let schema = resolve_schema(schema, root);

    if value.is_null() && schema.get("nullable") == Some(&Value::Bool(true)) {
        return Ok(());
    }
    if let Some(expected) = schema.get("const") {
        if value != expected {
            return Err(format!(
                "{}：期望常量 {}，实际 {}",
                field_path(path),
                expected,
                short_value(value)
            ));
        }
    }
    if let Some(Value::Array(values)) = schema.get("enum") {
        if !values.iter().any(|v| v == value) {
            return Err(format!(
                "{}：期望取值之一 {}，实际 {}",
                field_path(path),
                short_list(values),
                short_value(value)
            ));
        }
    }

    if let Some(Value::Array(branches)) = schema.get("anyOf") {
        if !branches
            .iter()
            .any(|b| validate_at(b, root, value, path).is_ok())
        {
            return Err(format!(
                "{}：期望 {}，实际 {}",
                field_path(path),
                describe_schema(schema, root),
                value_type(value)
            ));
        }
    }
    if let Some(Value::Array(branches)) = schema.get("oneOf") {
        let passed = branches
            .iter()
            .filter(|b| validate_at(b, root, value, path).is_ok())
            .count();
        if passed != 1 {
            return Err(format!(
                "{}：期望 {}，实际 {}",
                field_path(path),
                describe_schema(schema, root),
                value_type(value)
            ));
        }
    }

    let types = schema_types(schema);
    if !types.is_empty() && !types.iter().any(|t| matches_type(t, value)) {
        return Err(format!(
            "{}：期望 {}，实际 {}",
            field_path(path),
            types.join(" | "),
            value_type(value)
        ));
    }

    if let Some(obj) = value.as_object() {
        let props = schema.get("properties").and_then(Value::as_object);
        if let Some(Value::Array(required)) = schema.get("required") {
            for key in required.iter().filter_map(Value::as_str) {
                if !obj.contains_key(key) {
                    let expected = props
                        .and_then(|p| p.get(key))
                        .map(|s| describe_schema(s, root))
                        .unwrap_or_else(|| "any".to_string());
                    return Err(format!(
                        "{}：缺少必填字段（期望 {}）",
                        field_path(&join_path(path, key)),
                        expected
                    ));
                }
            }
        }
        for (key, item) in obj {
            let child = join_path(path, key);
            if let Some(prop_schema) = props.and_then(|p| p.get(key)) {
                validate_at(prop_schema, root, item, &child)?;
            } else if let Some(extra) = schema.get("additionalProperties") {
                match extra {
                    Value::Bool(false) => {
                        return Err(format!(
                            "{}：不是允许的参数（额外字段）",
                            field_path(&child)
                        ));
                    }
                    Value::Object(_) => {
                        validate_at(extra, root, item, &child)?;
                    }
                    _ => {}
                }
            }
        }
    }

    if let (Some(items), Some(items_schema)) = (value.as_array(), schema.get("items")) {
        if let Some(single) = items_schema.as_object() {
            for (index, item) in items.iter().enumerate() {
                if let Some(prefix) = schema.get("prefixItems").and_then(Value::as_array) {
                    if let Some(prefix_schema) = prefix.get(index) {
                        validate_at(prefix_schema, root, item, &join_index(path, index))?;
                        continue;
                    }
                }
                validate_at(&Value::Object(single.clone()), root, item, &join_index(path, index))?;
            }
        } else if let Some(tuple) = items_schema.as_array() {
            for (index, item) in items.iter().enumerate() {
                if let Some(slot) = tuple.get(index) {
                    validate_at(slot, root, item, &join_index(path, index))?;
                }
            }
        }
    }

    Ok(())
}

fn matches_type(expected: &str, value: &Value) -> bool {
    match expected {
        "null" => value.is_null(),
        "boolean" => value.is_boolean(),
        "string" => value.is_string(),
        "number" => value.is_number(),
        "integer" => value
            .as_f64()
            .map(|n| n.is_finite() && n.fract() == 0.0)
            .unwrap_or(false),
        "object" => value.is_object(),
        "array" => value.is_array(),
        _ => true,
    }
}

fn value_type(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(n) => {
            if n.as_f64().map(|f| f.fract() == 0.0).unwrap_or(false) {
                "integer"
            } else {
                "number"
            }
        }
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

fn field_path(path: &str) -> String {
    if path.is_empty() {
        "参数".to_string()
    } else {
        path.to_string()
    }
}

fn join_path(base: &str, key: &str) -> String {
    format!("{}/{}", base, key)
}

fn join_index(base: &str, index: usize) -> String {
    format!("{}/{}", base, index)
}

fn short_value(value: &Value) -> String {
    let text = value.to_string();
    if text.chars().count() > 40 {
        format!("{}…", text.chars().take(40).collect::<String>())
    } else {
        text
    }
}

fn short_list(values: &[Value]) -> String {
    let parts: Vec<String> = values.iter().take(6).map(short_value).collect();
    if values.len() > 6 {
        format!("{}, …", parts.join(", "))
    } else {
        parts.join(", ")
    }
}

/// 生成人类可读的期望签名：顶层对象展开字段与必填标记，其余给出类型。
pub fn describe_schema(schema: &Value, root: &Value) -> String {
    if !schema.is_object() {
        return "any".to_string();
    }
    let schema = resolve_schema(schema, root);
    if let Some(values) = schema.get("enum").and_then(Value::as_array) {
        return short_list(values);
    }
    if schema.get("type").is_none() {
        if schema.get("anyOf").is_some() && schema.get("oneOf").is_some() {
            return "any".to_string();
        }
        if let Some(branches) = schema
            .get("anyOf")
            .or_else(|| schema.get("oneOf"))
            .and_then(Value::as_array)
        {
            return branches
                .iter()
                .map(|b| describe_schema(b, root))
                .collect::<Vec<_>>()
                .join(" | ");
        }
        return "any".to_string();
    }
    let types = schema_types(schema);
    if types.len() > 1 {
        return types.join(" | ");
    }
    match types.first().copied().unwrap_or("any") {
        "object" => {
            let props = schema.get("properties").and_then(Value::as_object);
            let Some(props) = props else {
                return "object".to_string();
            };
            let required: Vec<&str> = schema
                .get("required")
                .and_then(Value::as_array)
                .map(|arr| arr.iter().filter_map(Value::as_str).collect())
                .unwrap_or_default();
            let fields: Vec<String> = props
                .iter()
                .map(|(key, prop)| {
                    let mark = if required.contains(&key.as_str()) {
                        "（必填）"
                    } else {
                        ""
                    };
                    format!("{key}: {}{mark}", describe_schema(prop, root))
                })
                .collect();
            let text = format!("{{{}}}", fields.join(", "));
            if text.chars().count() > 400 {
                format!("{}…", text.chars().take(400).collect::<String>())
            } else {
                text
            }
        }
        "array" => {
            let item = schema
                .get("items")
                .filter(|v| v.is_object())
                .map(|s| describe_schema(s, root));
            match item {
                Some(item) => format!("array<{item}>"),
                None => "array".to_string(),
            }
        }
        other => other.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn object(properties: Value, required: &[&str]) -> Value {
        json!({
            "type": "object",
            "properties": properties,
            "required": required,
        })
    }

    #[test]
    fn accepts_valid_args_unchanged() {
        let schema = object(
            json!({
                "path": {"type": "string"},
                "start_line": {"type": "integer"},
                "end_line": {"type": ["integer", "string"]},
                "enabled": {"type": "boolean"},
            }),
            &["path"],
        );
        let args = json!({
            "path": "src/main.rs",
            "start_line": 2,
            "end_line": "end",
            "enabled": true,
        });
        assert_eq!(repair_tool_args(&schema, args.clone()).unwrap(), args);
    }

    #[test]
    fn repairs_numeric_boolean_and_nullable_strings() {
        let schema = object(
            json!({
                "number": {"type": "number"},
                "integer": {"type": "integer"},
                "enabled": {"type": "boolean"},
                "nullable": {"type": ["integer", "null"]},
                "count": {"type": "integer"},
            }),
            &[],
        );
        let repaired = repair_tool_args(
            &schema,
            json!({
                "number": "1.5",
                "integer": "42",
                "enabled": "false",
                "nullable": "3",
                "count": "2",
            }),
        )
        .unwrap();
        assert_eq!(
            repaired,
            json!({
                "number": 1.5,
                "integer": 42,
                "enabled": false,
                "nullable": 3,
                "count": 2,
            })
        );
    }

    #[test]
    fn does_not_repair_ambiguous_or_invalid_scalars() {
        let schema = object(
            json!({
                "empty": {"type": "number"},
                "infinite": {"type": "number"},
                "fractional": {"type": "integer"},
                "unsafe": {"type": "integer"},
                "uppercase": {"type": "boolean"},
                "ambiguous": {"anyOf": [{"type": "number"}, {"type": "integer"}]},
                "unknown": {},
            }),
            &[],
        );
        let input = json!({
            "empty": " ",
            "infinite": "Infinity",
            "fractional": "1.5",
            "unsafe": "9007199254740992",
            "uppercase": "TRUE",
            "ambiguous": "2",
            "unknown": "6",
        });
        let repaired = repair_value(&schema, input.clone(), &schema, 0);
        assert_eq!(repaired, input, "歧义/非法值必须保持原样，不能猜测类型");
    }

    #[test]
    fn parses_stringified_root_object_and_nested_containers() {
        let schema = object(
            json!({
                "count": {"type": "integer"},
                "item": object(json!({"enabled": {"type": "boolean"}}), &[]),
                "list": {"type": "array", "items": {"type": "integer"}},
            }),
            &[],
        );
        let root = Value::String(
            r#"{"count":"2","item":"{\"enabled\":\"false\"}","list":"[\"3\"]"}"#.to_string(),
        );
        let repaired = repair_tool_args(&schema, root).unwrap();
        assert_eq!(
            repaired,
            json!({"count": 2, "item": {"enabled": false}, "list": [3]})
        );

        // 无法解析成对象的字符串不强行改
        let broken = Value::String("{broken".into());
        assert!(repair_tool_args(&schema, broken.clone()).is_err());
        assert_eq!(repair_value(&schema, broken.clone(), &schema, 0), broken);
    }

    #[test]
    fn removes_optional_null_and_empty_placeholder_only_when_provable() {
        let schema = object(
            json!({
                "optional": {"type": "string"},
                "required": {"type": "string"},
                "nullable": {"type": "string", "nullable": true},
                "union": {"anyOf": [{"type": "integer"}, {"type": "null"}]},
                "placeholder": {"type": "integer"},
                "array": {"type": "array", "items": {"type": "string"}},
                "object": {"type": "object"},
                "unknown": {},
            }),
            &["required"],
        );
        let input = json!({
            "optional": null,
            "required": "keep",
            "nullable": null,
            "union": null,
            "placeholder": {},
            "array": {},
            "object": {},
            "unknown": null,
        });
        let repaired = repair_value(&schema, input.clone(), &schema, 0);
        assert_eq!(
            repaired,
            json!({
                "required": "keep",
                "nullable": null,
                "union": null,
                "object": {},
                "unknown": null,
            })
        );
        // 占位被删后的结果应通过校验
        assert!(validate_tool_args(&schema, &repaired).is_ok());
    }

    #[test]
    fn preserves_composed_placeholder_and_nullable_required() {
        let property = json!({"value": {"type": "string"}});
        let schema = json!({
            "type": "object",
            "properties": property,
            "allOf": [{"required": ["value"]}],
        });
        let input = json!({"value": null});
        let repaired = repair_value(&schema, input.clone(), &schema, 0);
        assert_eq!(repaired, input, "父级组合 schema 可能声明必填，不能丢 null");
    }

    #[test]
    fn removes_extras_only_from_closed_objects_with_required_present() {
        let schema = json!({
            "type": "object",
            "properties": {
                "known": {"type": "integer"},
                "closed": {
                    "type": "object",
                    "properties": {"keep": {"type": "integer"}},
                    "additionalProperties": false,
                },
                "open": {
                    "type": "object",
                    "properties": {"keep": {"type": "integer"}},
                },
                "items": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {"keep": {"type": "integer"}},
                        "additionalProperties": false,
                    },
                },
            },
            "additionalProperties": false,
        });
        let input = json!({
            "known": "2",
            "extra": true,
            "closed": {"keep": "3", "extra": true},
            "open": {"keep": "4", "extra": true},
            "items": [{"keep": "5", "extra": true}],
        });
        let repaired = repair_tool_args(&schema, input).unwrap();
        assert_eq!(
            repaired,
            json!({
                "known": 2,
                "closed": {"keep": 3},
                "open": {"keep": 4, "extra": true},
                "items": [{"keep": 5}],
            })
        );
    }

    #[test]
    fn keeps_extras_when_required_fields_missing_so_error_is_actionable() {
        let schema = json!({
            "type": "object",
            "properties": {"path": {"type": "string"}},
            "required": ["path"],
            "additionalProperties": false,
        });
        let input = json!({"extra": true});
        let repaired = repair_value(&schema, input.clone(), &schema, 0);
        assert_eq!(repaired, input);
        let err = repair_tool_args(&schema, input).unwrap_err();
        assert!(err.contains("/path"), "{err}");
        assert!(err.contains("缺少必填字段"), "{err}");
        assert!(err.contains("期望签名"), "{err}");
    }

    #[test]
    fn preserves_unknown_keys_when_patterned_ownership_is_ambiguous() {
        let schema = json!({
            "type": "object",
            "properties": {"known": {"type": "integer"}},
            "additionalProperties": false,
            "patternProperties": {"^match$": {"type": "integer"}},
        });
        let input = json!({"known": 1, "match": "2", "extra": true});
        let repaired = repair_value(&schema, input.clone(), &schema, 0);
        assert_eq!(repaired, input);
    }

    #[test]
    fn preserves_properties_of_composed_closed_object() {
        for keyword in ["allOf", "anyOf", "oneOf"] {
            let mut schema = json!({
                "type": "object",
                "properties": {"name": {"type": "string"}},
                "additionalProperties": false,
            });
            schema[keyword] = json!([{"type": "object", "properties": {"name": {"type": "string"}}}]);
            let input = json!({"name": "example", "extra": true});
            let repaired = repair_value(&schema, input.clone(), &schema, 0);
            assert_eq!(repaired, input, "组合 schema 下不清理多余字段: {keyword}");
        }
    }

    #[test]
    fn aliases_cwd_to_workdir_only_when_schema_declares_it() {
        let shell = json!({
            "type": "object",
            "properties": {
                "command": {"type": "string"},
                "workdir": {"type": "string"},
            },
            "required": ["command"],
            "additionalProperties": false,
        });
        let repaired = repair_tool_args(&shell, json!({"command": "pwd", "cwd": "/w"})).unwrap();
        assert_eq!(repaired, json!({"command": "pwd", "workdir": "/w"}));

        // 已显式提供 workdir 时不覆盖
        let repaired = repair_tool_args(
            &shell,
            json!({"command": "pwd", "cwd": "/ignored", "workdir": "/kept"}),
        )
        .unwrap();
        assert_eq!(repaired, json!({"command": "pwd", "workdir": "/kept"}));

        // 其他工具没有 workdir，cwd 按闭合对象多余字段被移除
        let other = json!({
            "type": "object",
            "properties": {"command": {"type": "string"}},
            "required": ["command"],
            "additionalProperties": false,
        });
        let repaired = repair_tool_args(&other, json!({"command": "pwd", "cwd": "/w"})).unwrap();
        assert_eq!(repaired, json!({"command": "pwd"}));
    }

    #[test]
    fn repairs_tuple_and_dictionary_items() {
        let schema = object(
            json!({
                "pair": {
                    "type": "array",
                    "prefixItems": [{"type": "integer"}, {"type": "boolean"}],
                },
                "counts": {
                    "type": "object",
                    "additionalProperties": {"type": "integer"},
                },
            }),
            &[],
        );
        let repaired = repair_tool_args(
            &schema,
            json!({"pair": ["2", "false"], "counts": {"first": "2"}}),
        )
        .unwrap();
        assert_eq!(
            repaired,
            json!({"pair": [2, false], "counts": {"first": 2}})
        );
    }

    #[test]
    fn error_includes_field_path_and_expected_signature() {
        let schema = object(
            json!({
                "path": {"type": "string"},
                "start_line": {"type": "integer"},
                "items": {
                    "type": "array",
                    "items": object(json!({"count": {"type": "integer"}}), &["count"]),
                },
            }),
            &["path"],
        );

        let err = repair_tool_args(&schema, json!({})).unwrap_err();
        assert!(err.contains("/path"), "{err}");
        assert!(err.contains("string"), "{err}");
        assert!(err.contains("path: string（必填）"), "{err}");

        let err = repair_tool_args(&schema, json!({"path": "a", "start_line": "oops"})).unwrap_err();
        assert!(err.contains("/start_line"), "{err}");
        assert!(err.contains("期望 integer"), "{err}");

        let err = repair_tool_args(
            &schema,
            json!({"path": "a", "items": [{"count": "x"}]}),
        )
        .unwrap_err();
        assert!(err.contains("/items/0/count"), "{err}");
        assert!(err.contains("期望 integer"), "{err}");

        let err = repair_tool_args(&schema, json!("not an object")).unwrap_err();
        assert!(err.contains("期望 object"), "{err}");
    }

    #[test]
    fn local_refs_and_required_leaf_are_checked() {
        let schema = json!({
            "type": "object",
            "properties": {
                "count": {"$ref": "#/$defs/integer"},
                "nested": {"$ref": "#/$defs/nested"},
            },
            "required": ["nested"],
            "$defs": {
                "integer": {"type": "integer"},
                "nested": {
                    "type": "object",
                    "properties": {"flag": {"type": "boolean"}},
                    "required": ["flag"],
                },
            },
        });
        let repaired = repair_tool_args(
            &schema,
            json!({"count": "3", "nested": {"flag": "true"}}),
        )
        .unwrap();
        assert_eq!(repaired, json!({"count": 3, "nested": {"flag": true}}));

        let err = repair_tool_args(&schema, json!({"nested": {}})).unwrap_err();
        assert!(err.contains("/nested/flag"), "{err}");
    }

    #[test]
    fn union_with_literal_end_repairs_numeric_string_and_rejects_unknown() {
        let repaired = check_tool_args(
            "read_file",
            json!({"path": "/a.md", "end_line": "5"}),
        )
        .unwrap();
        assert_eq!(repaired["end_line"], 5, "数字字符串应修复为整数");

        let kept = check_tool_args(
            "read_file",
            json!({"path": "/a.md", "end_line": "end"}),
        )
        .unwrap();
        assert_eq!(kept["end_line"], "end", "合法字面量保持不变");

        let err = check_tool_args(
            "read_file",
            json!({"path": "/a.md", "end_line": "oops"}),
        )
        .unwrap_err();
        assert!(err.contains("/end_line"), "{err}");
        assert!(err.contains("integer | \"end\""), "{err}");
    }

    #[test]
    fn builtin_tool_schema_is_applied() {
        let ok = check_tool_args(
            "write_file",
            json!({"path": "/.gitignore", "content": "node_modules/\n*.log\n"}),
        )
        .unwrap();
        assert_eq!(ok["path"], "/.gitignore");

        let repaired = check_tool_args(
            "read_file",
            json!({"path": "/a.md", "start_line": "2"}),
        )
        .unwrap();
        assert_eq!(repaired["start_line"], 2);

        let err = check_tool_args("write_file", json!({"path": "/a.md"})).unwrap_err();
        assert!(err.contains("/content"), "{err}");
        assert!(err.contains("content: string（必填）"), "{err}");

        // 无 schema 的工具原样放行
        let args = json!({"anything": true});
        assert_eq!(check_tool_args("unknown_tool", args.clone()).unwrap(), args);
    }
}
