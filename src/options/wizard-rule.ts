// 首次配置向导的进入判定与步骤恢复（0.4.3）：纯函数，不触碰 chrome / DOM，供白盒单测直接覆盖。
// 草稿（ps.wizardDraft，仅本机）在向导第①②步自动暂存；「下一步」测试通过后清对应步骤的草稿并记下步骤号，
// 重开设置页时凭草稿回到离开时的步骤继续。
import type { WizardDraft } from '../shared/storage';

export type WizardStep = 1 | 2 | 3;

/** 打开设置页时是否进入向导：
 *  - 已走完向导（done）→ 不进（常规页；遗留草稿由常规页回填为未保存修改）；
 *  - 未走完但已有可用模型密钥（第①步通过后已建卡）→ 仅当留有草稿时才回向导继续，
 *    否则是老用户在常规页配好、不进向导；
 *  - 其余（全新安装，无密钥）→ 进向导。 */
export function entersWizard(done: boolean, hasConfiguredKey: boolean, draft: WizardDraft | null): boolean {
  return !done && (!hasConfiguredKey || !!draft);
}

/** 回到草稿记录的步骤；无草稿或异常值回第①步 */
export function wizardStepFromDraft(draft: WizardDraft | null): WizardStep {
  return draft?.step === 2 ? 2 : draft?.step === 3 ? 3 : 1;
}
