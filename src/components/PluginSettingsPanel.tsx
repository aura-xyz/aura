/**
 * 插件通用设置表单面板（v0.10.0 office-toolkit）。
 *
 * 宿主按插件 `settingsSchema` 渲染分区与字段（Select/Input/Switch），
 * 读写经后端 `get_plugin_settings` / `set_plugin_settings` 落到 DB：
 * 禁用保留设置、卸载清理；界面与文案全部来自插件 schema，主包不硬编码。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Briefcase, RotateCcw } from "lucide-react";
import Button from "./ui/Button";
import HelpTip from "./ui/HelpTip";
import Input from "./ui/Input";
import SettingsCard from "./ui/SettingsCard";
import Select from "./Select";
import Switch from "./Switch";
import type { PluginRuntime } from "../lib/plugins";
import { errorText, getPluginSettings, setPluginSettings } from "../lib/plugins";
import {
  allPluginSettingFields,
  defaultPluginSettingsValues,
  normalizePluginSettingsSchema,
  normalizePluginSettingsValues,
  type PluginSettingField,
  type PluginSettingsValues,
} from "../lib/pluginSettingsSchema";

interface Props {
  runtime: PluginRuntime;
  settingId: string;
}

type SaveState = "idle" | "saving" | "saved" | "error";

export default function PluginSettingsPanel({ runtime, settingId }: Props) {
  const schema = useMemo(
    () => normalizePluginSettingsSchema(runtime.settingsSchemaConfig),
    [runtime.settingsSchemaConfig],
  );
  const [values, setValues] = useState<PluginSettingsValues>(() =>
    schema ? defaultPluginSettingsValues(schema) : {},
  );
  const [loading, setLoading] = useState(Boolean(schema));
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const [saveError, setSaveError] = useState<string | null>(null);
  const saveSeq = useRef(0);
  const alive = useRef(true);
  const settingLabel =
    runtime.settings.find((s) => s.id === settingId)?.label || runtime.name;

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    if (!schema) return;
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    getPluginSettings(runtime.id)
      .then((raw) => {
        if (cancelled) return;
        setValues(normalizePluginSettingsValues(schema, raw));
      })
      .catch((e) => {
        if (!cancelled) setLoadError(errorText(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [runtime.id, schema]);

  const persist = useCallback(
    (next: PluginSettingsValues) => {
      if (!schema) return;
      setValues(next);
      setSaveError(null);
      setSaveState("saving");
      const seq = ++saveSeq.current;
      setPluginSettings(runtime.id, next)
        .then(() => {
          if (!alive.current || seq !== saveSeq.current) return;
          setSaveState("saved");
        })
        .catch((e) => {
          if (!alive.current || seq !== saveSeq.current) return;
          setSaveState("error");
          setSaveError(errorText(e));
        });
    },
    [runtime.id, schema],
  );

  function updateField(field: PluginSettingField, raw: unknown) {
    if (!schema) return;
    const next = normalizePluginSettingsValues(schema, {
      ...values,
      [field.id]: raw,
    });
    persist(next);
  }

  if (!schema) {
    return (
      <SettingsCard
        title={
          <span className="flex items-center gap-2">
            <Briefcase size={15} aria-hidden className="text-secondary" />
            {settingLabel}
          </span>
        }
      >
        <p role="alert" className="text-sm text-danger">
          设置配置无效：插件提供的 settingsSchema 无法解析。请重新安装插件或联系插件作者。
        </p>
      </SettingsCard>
    );
  }

  const defaults = defaultPluginSettingsValues(schema);
  const isDefault = JSON.stringify(values) === JSON.stringify(defaults);
  const hasFields = allPluginSettingFields(schema).length > 0;

  return (
    <SettingsCard
      title={
        <span className="flex items-center gap-2">
          <Briefcase size={15} aria-hidden className="text-secondary" />
          {schema.title || settingLabel}
        </span>
      }
      description={schema.description}
    >
      {loadError && (
        <p
          role="alert"
          className="mb-3 rounded-md border border-danger-border bg-danger-bg px-3 py-2 text-xs text-danger"
        >
          读取设置失败：{loadError}
        </p>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-xs text-secondary">
          当前插件：<span className="text-primary">{runtime.name}</span>
          <span className="ml-2 font-mono text-tertiary">v{runtime.version}</span>
          {saveState === "saving" && (
            <span className="ml-3 text-tertiary" role="status">
              正在保存…
            </span>
          )}
          {saveState === "saved" && (
            <span className="ml-3 text-success" role="status">
              已保存
            </span>
          )}
        </p>
        <Button
          variant="secondary"
          size="sm"
          disabled={isDefault || loading}
          onClick={() => persist(defaults)}
        >
          <RotateCcw size={12} aria-hidden className="mr-1" />
          恢复默认
        </Button>
      </div>

      {saveError && (
        <p role="alert" className="mt-2 text-xs text-danger">
          保存失败：{saveError}
        </p>
      )}

      {loading ? (
        <p className="mt-4 text-sm text-secondary">正在读取设置…</p>
      ) : !hasFields ? (
        <p className="mt-4 text-sm text-secondary">该插件未声明可配置项。</p>
      ) : (
        <div className="mt-4 flex flex-col gap-5">
          {schema.sections.map((sec, si) => (
            <section
              key={`${sec.title}-${si}`}
              className={si > 0 ? "border-t border-subtle pt-4" : ""}
            >
              <h3 className="text-sm font-semibold text-primary">{sec.title}</h3>
              {sec.description && (
                <p className="mt-0.5 text-xs text-secondary">{sec.description}</p>
              )}
              <div className="mt-3 flex flex-col gap-3.5">
                {sec.fields.map((field) => {
                  const value = values[field.id] ?? field.default;
                  return (
                    <div
                      key={field.id}
                      className="flex flex-wrap items-center justify-between gap-3"
                    >
                      <div className="min-w-0">
                        <span className="flex items-center gap-1.5 text-sm text-primary">
                          {field.label}
                          {field.description && (
                            <HelpTip label={field.description} />
                          )}
                        </span>
                      </div>
                      <div className="w-48 shrink-0">
                        {field.kind === "select" ? (
                          <Select
                            value={String(value)}
                            options={field.options}
                            onChange={(v) => updateField(field, v)}
                            aria-label={field.label}
                          />
                        ) : field.kind === "boolean" ? (
                          <div className="flex justify-end">
                            <Switch
                              checked={Boolean(value)}
                              label={field.label}
                              onChange={() => updateField(field, !value)}
                            />
                          </div>
                        ) : field.kind === "number" ? (
                          <Input
                            type="number"
                            aria-label={field.label}
                            min={field.min}
                            max={field.max}
                            step={field.step}
                            value={String(value)}
                            onChange={(e) =>
                              updateField(field, e.currentTarget.value)
                            }
                          />
                        ) : (
                          <Input
                            aria-label={field.label}
                            value={String(value)}
                            placeholder={field.placeholder}
                            maxLength={field.maxLength}
                            mono={field.id.toLowerCase().includes("dir")}
                            onChange={(e) =>
                              updateField(field, e.currentTarget.value)
                            }
                          />
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          ))}
        </div>
      )}
    </SettingsCard>
  );
}
