"use client";

// 模型标签编辑弹窗：复用共享 Modal 与 Button，支持推荐标签与价格标签设置。
import { useState } from "react";
import Modal from "@/shared/components/Modal";
import Button from "@/shared/components/Button";
// 词组翻译。
import { translate } from "./modelToolsI18n";
// 两套标签枚举与配色。
import { MODEL_PRICE_META, MODEL_ROLE_META } from "./modelToolsUtils";

// 单组标签的选择行：点击已选项可清除，实现「三态」（无标签 / 选中）。
function TagOptionRow({ title, meta, value, onChange, group }) {
  // 渲染一组单选项。
  return (
    <div className="space-y-1.5">
      <div className="text-[11px] font-medium text-text-muted">{title}</div>
      <div className="flex flex-wrap gap-1.5">
        {meta.map((item) => {
          // 当前项是否已选中。
          const active = value === item.key;
          // 选中项加粗边框并高亮。
          const className = active ? item.className : "border-border bg-surface text-text-muted hover:border-brand-500/40 hover:text-text-main";
          // 渲染选项按钮。
          return (
            <button
              key={item.key}
              type="button"
              data-tag-option={`${group}:${item.key}`}
              data-active={active ? "true" : null}
              aria-pressed={active}
              title={active ? translate("Click again to clear this tag") : translate(item.label)}
              className={`inline-flex items-center rounded border px-2 py-1 text-[11px] font-medium transition ${className}`}
              onClick={() => {
                // 再次点击已选项表示清除。
                onChange(active ? null : item.key);
              }}
            >
              {translate(item.label)}
            </button>
          );
        })}
        {value ? (
          <button
            type="button"
            data-tag-clear={group}
            className="inline-flex items-center rounded border border-dashed border-border px-2 py-1 text-[11px] text-text-muted transition hover:border-brand-500/40 hover:text-brand-500"
            onClick={() => {
              // 清除该组标签。
              onChange(null);
            }}
          >
            {translate("Clear")}
          </button>
        ) : null}
      </div>
    </div>
  );
}

// 标签编辑弹窗本体。
// 切换模型时由父组件用 key 重新挂载，因此草稿状态在挂载时一次性初始化。
export default function ModelTagEditor({ open, modelId, leaf, value, onSave, onClose }) {
  // 弹窗内的草稿状态。
  const [role, setRole] = useState(value?.role || null);
  // 价格标签草稿。
  const [price, setPrice] = useState(value?.price || null);
  // 保存中状态，防止重复提交。
  const [saving, setSaving] = useState(false);

  // 提交前确认按钮禁用条件：保存中。
  const disabled = saving;

  // 保存标签并关闭弹窗。
  const submit = () => {
    // 防止重复点击。
    if (disabled) return;
    // 进入保存状态。
    setSaving(true);
    // onSave 返回 Promise 时等待完成再关闭。
    Promise.resolve(onSave?.({ role, price }))
      // 成功后关闭弹窗。
      .then(() => onClose?.())
      // 失败时恢复可编辑状态，错误提示由上层统一处理。
      .catch(() => setSaving(false));
  };

  // 复用共享 Modal（含 Portal、滚动锁、Esc 与多主题适配）。
  return (
    <Modal
      isOpen={open}
      onClose={onClose}
      title={translate("Edit model tags")}
      size="md"
      footer={(
        <div className="flex w-full items-center justify-end gap-2">
          <Button size="sm" variant="ghost" onClick={onClose} disabled={saving}>{translate("Cancel")}</Button>
          <Button size="sm" data-tag-save loading={saving} onClick={submit}>
            {saving ? translate("Saving…") : translate("Save")}
          </Button>
        </div>
      )}
    >
      <div className="space-y-4">
        <div className="break-all font-mono text-[11px] text-text-muted" title={modelId}>{leaf || modelId}</div>
        <TagOptionRow title={translate("Recommendation tag")} meta={MODEL_ROLE_META} value={role} onChange={setRole} group="role" />
        <TagOptionRow title={translate("Price tag")} meta={MODEL_PRICE_META} value={price} onChange={setPrice} group="price" />
      </div>
    </Modal>
  );
}
