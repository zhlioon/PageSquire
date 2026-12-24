// 失败回复的就地错误说明与恢复操作（纯展示组件，从 App.renderReply 抽出，
// 行为、文案、data-testid、出现条件与原内联 JSX 逐条等价；不触碰 chrome 与 App 其余状态）。
// 操作层级（错误靠近发生位置，见 DESIGN.md §7.4）：
// - checkTaskBeforeRetry：只有提示文字（写入/转写工具已开始，禁止盲重放的保护不变）
// - 可直接重试（最后一条失败回复，问题在前、未归档、有 mid）：
//     带 modelIssue 且模型本地配置不可用（modelBlocked）→ 重试明确不可用，不渲染重试按钮，
//     「去设置」升级为描边按钮（文案与可访问名不变）；其余 → 描边「重试」，
//     modelIssue 时并存文字级「去设置」；重试中显示「重试中…」并禁用（防重复提交）
// - 历史失败回复：只有文字级「编辑原问题」，不获得直接重试能力
import { Icon } from '../shared/ui/Icon';

export interface AnswerErrorProps {
  /** 错误正文（不改字号、颜色与文案规则） */
  error: string;
  /** 失败消息 id：有 id 才有直接恢复入口（与原渲染短路一致） */
  mid?: string;
  /** 模型配置相关失败（仅保留配置编号） */
  modelIssue?: { profileId?: string };
  /** 写入或转写工具已开始，重试前须人工核对 */
  checkTaskBeforeRetry?: boolean;
  /** 已归档的历史失败消息不再提供恢复入口 */
  archived?: boolean;
  /** 是否为会话末条消息（末条失败回复才可直接重试） */
  isLast: boolean;
  /** 前一条是否为用户消息（重试/编辑入口的既有前提） */
  prevIsUser: boolean;
  /** 回答生成中：重试与编辑禁用 */
  streaming: boolean;
  /** 消息编辑中：重试与编辑禁用 */
  editing: boolean;
  /** 模型本地配置不可用（modelProfiles.list 的 blocked） */
  modelBlocked: boolean;
  /** 本条消息正在重试：按钮禁用并显示「重试中…」 */
  retrying: boolean;
  onRetry: () => void;
  onEdit: () => void;
  onOpenSettings: () => void;
}

export function AnswerError(p: AnswerErrorProps) {
  // 「必须先修改配置」口径：仅当该失败带 modelIssue 且当前模型确实不可用时，
  // 才视为重试明确不可用（不扩大范围）
  const mustFixModel = !!p.modelIssue && p.modelBlocked;
  const canAct = !!p.mid && p.prevIsUser && !p.archived;
  return (
    <div class="answer-error" data-testid="answer-error">
      {p.error}
      <div class="model-help-actions">
        {p.checkTaskBeforeRetry ? <span>操作可能已执行，请先核对笔记或后台任务。</span>
          : canAct && (p.isLast ?
            (mustFixModel ? null :
              <button class="error-cta" data-testid="btn-retry-reply"
                disabled={p.streaming || p.editing || p.modelBlocked || p.retrying}
                onClick={p.onRetry}>
                <Icon name="refresh" size={16} />
                {p.retrying ? '重试中…' : '重试'}
              </button>)
            : <button class="text-button" disabled={p.streaming || p.editing} onClick={p.onEdit}>编辑原问题</button>)}
        {p.modelIssue && (mustFixModel ?
          <button class="error-cta" data-testid="btn-error-model-settings"
            onClick={p.onOpenSettings}>去设置</button>
          : <button class="text-button" data-testid="btn-error-model-settings"
            onClick={p.onOpenSettings}>去设置</button>)}
      </div>
    </div>
  );
}
