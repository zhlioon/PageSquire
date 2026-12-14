import { catalogModelLimits } from '../shared/model-presets';
import type { ModelLimits, Settings } from '../shared/types';

type BudgetSettings = Pick<Settings, 'llmBaseUrl' | 'llmModel' | 'llmProtocol' | 'llmLimits'>;

export interface ChatBudget extends ModelLimits {
  contextWindow: number;
  inputTokens: number;
  outputTokens: number;
  safetyTokens: number;
  /** 总窗口从哪里取得。各项显式覆盖互相独立。 */
  source: 'configured' | 'catalog' | 'estimated';
}

// 预设（生成数据 + 手写表）都查不到时的兜底窗口。依据 models.dev 2026-12-14 快照：
// 预设内 826 个「预设×模型」组合的窗口分布约 97% ≥128K、中位数 1,000,000、最小 4,000
// （volcengine/doubao-seed-translation-250915，次小 8,192），128K 比旧值 32_768 更贴近
// 现状，可明显减少对大窗口模型的输入额度误压。仅在「自定义或中转地址、且用户未填
// 上下文总窗口」时用到。
const ESTIMATED_CONTEXT_WINDOW = 131_072;
// 默认输出预留回到 0.4.4 及之前版本的 32_768：思考型模型（glm-5.3 系等）的思考与正文
// 共用输出上限，过小的默认值会被思考占满——2026-12-08 事故（B 站长视频总结）中 4_096
// 全部用于思考、正文 0 字；实测该模型正文约 1.83 汉字/token，4_096 只够写约 7_500 字。
const DEFAULT_MAX_OUTPUT = 32_768;

function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function resolveChatBudget(settings: BudgetSettings, requestedOutputTokens?: number): ChatBudget {
  const catalog = catalogModelLimits(settings.llmBaseUrl, settings.llmProtocol ?? 'chat-completions', settings.llmModel);
  const configuredWindow = positiveInteger(settings.llmLimits?.contextWindow);
  const catalogWindow = catalog?.contextWindow;
  const contextWindow = configuredWindow ?? catalogWindow ?? ESTIMATED_CONTEXT_WINDOW;
  const maxInputTokens = positiveInteger(settings.llmLimits?.maxInputTokens) ?? catalog?.maxInputTokens;
  const maxOutputTokens = positiveInteger(settings.llmLimits?.maxOutputTokens) ?? catalog?.maxOutputTokens;
  // 输出预留按整窗 5% 余量计算，与输入上限无关：max_tokens 是请求内保留的输出上限，
  // 不随 maxInputTokens 收紧而放大（行为与历史版本一致）。
  const windowSafety = Math.min(2_048, Math.floor(contextWindow * 0.05));
  // 首选输出先按「窗口的 1/8」缩放，默认值与调用方显式请求（如分段笔记的 8_192）一视同仁：
  // 小窗口模型若预留过大的输出额度，会把输入额度挤没。
  const preferredOutput = Math.min(
    positiveInteger(requestedOutputTokens) ?? DEFAULT_MAX_OUTPUT,
    Math.max(1, Math.floor(contextWindow / 8)),
  );
  // 用户在设置页配置的 maxOutputTokens 只作上限（往下压），不会把默认输出抬高。
  const outputTokens = Math.max(1, Math.min(preferredOutput, maxOutputTokens ?? preferredOutput, contextWindow - windowSafety));
  // 安全余量取「实际可用输入跨度」的 5%（P2-1：旧版按整窗 5% 且上限 2048，大窗口配小
  // maxInputTokens 时余量吃满输入额度导致 inputTokens 归零）。基数取窗口、输入上限与
  // 窗口减输出预留三者的最小值——输入跨度被封顶后余量不再随 maxInputTokens 增长，从而：
  //   inputTokens + outputTokens + safetyTokens <= contextWindow；
  //   inputTokens + safetyTokens <= maxInputTokens（配置时，无需 maxInputTokens >= safetyTokens 前提）；
  //   inputTokens 随 maxInputTokens 全区间单调不减，单位步长只增 0 或 1（无跳变、无回落）。
  const safetyTokens = Math.min(2_048, Math.floor(Math.min(contextWindow, maxInputTokens ?? contextWindow, contextWindow - outputTokens) * 0.05));
  const inputTokens = Math.max(0, Math.min(maxInputTokens ?? contextWindow, contextWindow - outputTokens) - safetyTokens);
  const source = configuredWindow ? 'configured' : catalogWindow ? 'catalog' : 'estimated';
  return { contextWindow, maxInputTokens, maxOutputTokens, outputTokens, inputTokens, safetyTokens, source };
}

/** 按最终序列化请求估算，兼顾中文、英文、混合内容和协议开销。具体用量由服务端分词器决定。 */
export function estimateInputTokens(payload: unknown): number {
  const serialized = JSON.stringify(payload) ?? '';
  let weightedUnits = 0;
  for (const character of serialized) {
    const point = character.codePointAt(0)!;
    if (point < 0x80) weightedUnits += 2;
    else if (point < 0x800) weightedUnits += 6;
    else if (point < 0x10000) weightedUnits += 9;
    else weightedUnits += 12;
  }
  return Math.ceil(weightedUnits / 6) + 8;
}

export function fitsChatBudget(budget: ChatBudget, payload: unknown): boolean {
  return estimateInputTokens(payload) <= budget.inputTokens;
}

/** 历史按时间正序传入。仅选择从最近一组起、在预算内连续的完整问答。 */
export function fitRecentChatHistory<T>(history: readonly (readonly T[])[], fits: (history: T[]) => boolean): T[] {
  let left = 0;
  let right = history.length;
  while (left < right) {
    const count = Math.ceil((left + right) / 2);
    const candidate = history.slice(-count).flat();
    if (fits(candidate)) left = count;
    else right = count - 1;
  }
  return left ? history.slice(-left).flat() : [];
}
