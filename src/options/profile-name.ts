// 模型配置自动命名（0.4.4）：向导第①步「下一步」建卡与常规页保存共用同一规则。
// 新建态不再渲染「配置名称」输入框（想改名走卡片「编辑」），名称由本规则自动生成，
// 消除「首次填写不用写名称、后续添加却要写」的不一致。
// 规则与 0.4.3 向导建卡口径逐例一致（向导是基准）：卡片名 =「厂家／套餐」下拉当前所示
// 套餐标签；下拉为自定义/未选 → 模型名。不管 planSource（用户手填地址被识别出的套餐
// 与用户在下拉里选的套餐，下拉显示相同，命名也必须相同）。
// 纯函数，不触碰 chrome / DOM，供白盒单测直接覆盖（qa/harness/profile-name-unit-test.mjs）。

/** 厂家／套餐选择状态（与 App.tsx 内 PlanSel 同形；命名只消费 label） */
export type AutoNamePlan = { provider: string; label: string } | null;

/** 自动命名输入：套餐选择状态（下拉当前值）+ 当前模型名 */
export type AutoNameInput = {
  planSel: AutoNamePlan;
  model: string;
};

/** 配置名称上限：与输入框 maxLength、卡片名称截断口径一致 */
export const PROFILE_NAME_MAX = 30;

/**
 * 模型配置自动命名规则（0.4.4，向导第①步与常规页保存两处统一，等同 0.4.3 向导口径）：
 *  - 「厂家／套餐」下拉所示套餐标签非空（trim 后）→ 标签截断到 30；
 *    换选套餐即按最后所选命名，不会停留在旧套餐；
 *  - 下拉为自定义/未选（planSel 为空或标签空白）→ 模型名裁剪后截断到 30；
 *  - 两者皆空回空串（实际保存路径中模型名为必填/已校验，此分支仅为防御）。
 */
export function autoProfileName(input: AutoNameInput): string {
  const label = input.planSel?.label ?? '';
  if (label.trim()) return label.slice(0, PROFILE_NAME_MAX);
  return (input.model ?? '').trim().slice(0, PROFILE_NAME_MAX);
}
