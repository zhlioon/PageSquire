// 设置页：A3 分类导航 —— AI 模型 / Obsidian / 笔记与归档 / 对话与通知 / 快捷键
// F1 首次配置向导（无 LLM key 时进入；3 步、跳过路径、完成落 ps.wizardDone）
// F3 未保存脏标记 + beforeunload + 连接验证状态持久化（ps.verifyState + key 指纹比对）
// F4 数据发送范围说明；A3：无效值就地校验并定位、密钥显示/隐藏
// 本轮（模型配置修复）：
// - 新建配置 URL/模型初始为空，占位提示只作指引不伪装已填值
// - 厂家／套餐（中文标签，按 provider+label 去重）→ 协议 → 预设 URL → 模型候选 的联动（需求 2/7/8）
// - 手填 URL 反向识别（matchPresetByUrl）；多套餐同入口只识别确定部分；urlSource 区分手填/预设
// - 模型候选展示层去重（需求 9）；测试成功/失败状态块化提高辨识度（需求 4）
// - 「恢复上一版」「撤销未保存修改」删除；带未保存修改的切换/编辑/删除/新增走丢弃确认层（需求 5/6）
// - 已保存配置紧凑卡片 + 折叠（默认 3 份、当前使用项置顶可见）（需求 10）
// 本轮（模型微调轮）：
// - 新建配置保存成功后默认切换为使用该配置（编辑保存不改使用状态）；回执区分两场景
// - 配置名称上限 30 字符：输入框 maxLength、套餐标签/模型名回退防御性截断、卡片名称单行省略
// 0.4.4（添加模型自动命名）：
// - 新建态不再渲染「配置名称」输入框（编辑态照旧），名称按 profile-name.ts 自动生成：
//   「厂家／套餐」下拉所示套餐 → 套餐标签，否则 → 模型名（截断 30）；向导第①步与常规页同一规则
// - 「添加模型配置」落点与聚焦改为厂家／套餐下拉（新建态首字段）；编辑态落点仍是配置名称
import { useEffect, useRef, useState } from 'preact/hooks';
import type { ComponentChild } from 'preact';
import type { ModelLimits, Settings } from '../shared/types';
import { MODEL_PRESETS, catalogModelLimits, matchPresetByUrl, presetsFor, protocolsForProvider, type ModelPreset } from '../shared/model-presets';
import { getModelProfiles, initializeModelProfiles, saveModelProfile, deleteModelProfile, setActiveModelProfile, setModelSync, settingsFromProfile, type ModelProfile } from '../shared/model-profiles';
import { DEFAULT_SETTINGS, REST_POLL_INTERVAL } from '../shared/constants';
import {
  getSettings,
  setSettings,
  getVerifyState,
  setVerifyState,
  isWizardDone,
  setWizardDone,
  getWizardDraft,
  patchWizardDraft,
  clearWizardDraftPart,
  clearWizardDraft,
  type VerifyState,
} from '../shared/storage';
import { probeRest, restConnFromSettings } from '../lib/localRest';
import { keyFingerprint } from '../lib/fingerprint';
import { llmOrigin } from '../lib/origin';
import {
  PANEL_SHORTCUT_META,
  DEFAULT_PANEL_SHORTCUTS,
  resolvePanelShortcuts,
  formatKeyCombo,
  validateCombo,
  panelConflict,
  browserCommandConflict,
  changedShortcutConflict,
  comboRiskHint,
  restoreConflictReason,
  findPanelConflicts,
  savedComboWarning,
  type PanelShortcutAction,
} from '../shared/shortcuts';
import { Logo, Icon } from '../shared/ui/Icon';
import { ModelNameCombobox } from '../shared/ui/ModelNameCombobox';
import { entersWizard, wizardStepFromDraft } from './wizard-rule';
import { autoProfileName } from './profile-name';
import { VisionHint, VisionStatus, VisualCache } from './VisualSettings';
import '../shared/design/tokens.css';
import '../shared/design/base.css';
import '../shared/design/components.css';
import './styles.css';

type TestState =
  | { phase: 'idle' }
  | { phase: 'testing' }
  | { phase: 'ok'; message: string }
  | { phase: 'fail'; kind: 'unreachable' | 'unauthorized' | 'error'; message: string };

type SaveState = { phase: 'idle' | 'saving' } | { phase: 'ok'; message: string } | { phase: 'fail'; message: string };

/** 卡片级连接测试状态（本轮新增）：每张已保存配置卡片独立测试，互不影响表单测试 */
type CardTestState =
  | { phase: 'testing' }
  | { phase: 'ok'; message: string }
  | { phase: 'fail'; message: string };

type LlmProtocol = NonNullable<Settings['llmProtocol']>;

/** 当前输入框 key 的指纹缓存：key 为算指纹时的原文。
 *  key 与当前输入不一致（正在输入/刚修改）→ 直接视为已修改，不等异步哈希完成，
 *  保证"输入框变化即刻转待重新验证"；指纹就绪后再做精确比对。 */
type KeyFp = { key: string; fp: string };

/** 厂家／套餐选择状态（UI 内部，不持久化；从 URL+协议+provider 可随时重推）。
 *  planSource 区分用户显式选择与 URL 识别：识别来源的套餐在 URL 改为未命中时回退自定义，
 *  用户显式选择的套餐在改为手填 URL 后保留（配合「使用预设地址」）。 */
type PlanSel = { provider: string; label: string };
type UrlSource = 'empty' | 'manual' | 'preset';

/** A3 分类（左侧导航；窄窗口横向滚动） */
type CategoryId = 'model' | 'obsidian' | 'notes' | 'conversation' | 'shortcuts';
const CATEGORIES: ReadonlyArray<readonly [CategoryId, string]> = [
  ['model', 'AI 模型'],
  ['obsidian', 'Obsidian'],
  ['notes', '笔记与归档'],
  ['conversation', '对话与通知'],
  ['shortcuts', '快捷键'],
];

/** 保存时就地校验的字段 → 所属分类（无效值定位到字段与分类）。
 *  llmApiKey 仅由向导「下一步」的必填校验产生（常规保存对空 Key 豁免，不拦此字段） */
type LimitField = keyof ModelLimits;
const LIMIT_FIELDS: ReadonlyArray<readonly [LimitField, string]> = [
  ['contextWindow', '上下文总窗口'],
  ['maxInputTokens', '单次最大输入'],
  ['maxOutputTokens', '单次最大输出'],
];
type ErrorField = 'llmBaseUrl' | 'llmApiKey' | 'llmModel' | LimitField | 'restPort' | 'sessionRetentionDays';
const FIELD_CATEGORY: Record<ErrorField, CategoryId> = {
  llmBaseUrl: 'model',
  llmApiKey: 'model',
  llmModel: 'model',
  contextWindow: 'model',
  maxInputTokens: 'model',
  maxOutputTokens: 'model',
  restPort: 'obsidian',
  sessionRetentionDays: 'conversation',
};
const ERROR_ORDER: ErrorField[] = ['llmBaseUrl', 'llmApiKey', 'llmModel', ...LIMIT_FIELDS.map(([key]) => key), 'restPort', 'sessionRetentionDays'];

const REST_PLUGIN_MARKET = 'https://obsidian.md/plugins?search=local%20rest%20api';
const REST_PLUGIN_GITHUB = 'https://github.com/coddingtonbear/obsidian-local-rest-api';

const PROTOCOL_LABELS: Record<LlmProtocol, string> = {
  'chat-completions': 'OpenAI Chat Completions',
  responses: 'OpenAI Responses',
  messages: 'Anthropic Messages',
};
const ALL_PROTOCOLS: LlmProtocol[] = ['chat-completions', 'responses', 'messages'];

/** 厂家固定顺序表（本轮）：列表不再按数据首现顺序，改按「模型 API 调用量」公开榜单排定。
 *  依据（2026-02 中国企业级日均 token 份额榜 + OpenRouter 2026 全球调用量榜）：
 *  1 阿里云百炼（份额 32.1% 第一）2 火山方舟（21.3% 第二）3 DeepSeek（18.4% 第三，个人开发者直连热度最高）
 *  4 智谱 AI（GLM-5 稳居 OpenRouter 全球调用量前五）5 MiniMax（M2.5 曾登 OpenRouter 全球周榜第一，M3.1 Flash 第七）
 *  6 Kimi / Moonshot（K3.1 Pro OpenRouter 第八）
 *  7 腾讯 TokenHub / 8 小米 MiMo / 9 阶跃星辰（暂无权威榜单，按平台体量一般认知）
 *  10 OpenAI / 11 Anthropic / 12 Google（海外三家国内直连调用量低，固定垫底）。
 *  防呆：数据中出现而本表未登记的 provider 追加到末尾并 console.warn——未来新增厂家不会静默消失。 */
const PROVIDER_ORDER: ReadonlyArray<string> = [
  '阿里云百炼',
  '火山方舟',
  'DeepSeek',
  '智谱 AI',
  'MiniMax',
  'Kimi / Moonshot',
  '腾讯 TokenHub',
  '小米 MiMo',
  '阶跃星辰',
  'OpenAI',
  'Anthropic',
  'Google',
];

/** 厂家列表（需求 7）：按 provider 分组、provider+label 去重，provider 按 PROVIDER_ORDER 固定排序；
 *  协议是独立下拉不在列表中重复。MODEL_PRESETS 为静态数据，模块级计算一次。 */
const PLAN_GROUPS: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = (() => {
  const byProvider = new Map<string, string[]>();
  for (const p of MODEL_PRESETS) {
    let labels = byProvider.get(p.provider);
    if (!labels) {
      labels = [];
      byProvider.set(p.provider, labels);
    }
    if (!labels.includes(p.label)) labels.push(p.label);
  }
  const ordered: string[] = [];
  for (const provider of PROVIDER_ORDER) {
    if (byProvider.has(provider)) ordered.push(provider);
  }
  for (const provider of byProvider.keys()) {
    if (!PROVIDER_ORDER.includes(provider)) {
      console.warn(`[PageSquire] 厂家「${provider}」未登记固定顺序（PROVIDER_ORDER），已追加到列表末尾`);
      ordered.push(provider);
    }
  }
  return ordered.map((provider) => [provider, byProvider.get(provider)!] as const);
})();

const planKey = (plan: PlanSel) => `${plan.provider}|${plan.label}`;

/** 某厂家／套餐在某协议下的预设（同 label+provider+protocol 唯一） */
function presetForPlan(provider: string, label: string, protocol: LlmProtocol): ModelPreset | undefined {
  return presetsFor(provider, protocol).find((p) => p.label === label);
}

/** 该厂家／套餐实际支持且已接入的协议（协议下拉选项） */
function planProtocols(provider: string, label: string): LlmProtocol[] {
  return protocolsForProvider(provider).filter((proto) => presetsFor(provider, proto).some((p) => p.label === label));
}

/** 模型候选（需求 9 展示层去重）：按规范化 URL+协议取命中预设的模型并集，Set 去重。
 *  同一入口多套餐（如智谱国内版与 Coding 套餐共用 /api/v1）此前会重复展开同一模型。 */
function modelCandidates(baseUrl: string, protocol: LlmProtocol): string[] {
  const m = matchPresetByUrl(baseUrl);
  if (!m) return [];
  return [...new Set(m.presets.filter((p) => p.protocol === protocol).flatMap((p) => p.models))];
}

/** 域名守卫（需求 8）：地址域名变化且密钥非空 → 应清空密钥并就地说明，
 *  避免把上一厂家的 Key 意外带入并发送给新地址。 */
function keyDomainGuard(prevUrl: string, nextUrl: string, apiKey: string): { clear: boolean; notice: string } {
  if (!apiKey.trim()) return { clear: false, notice: '' };
  const from = llmOrigin(prevUrl);
  const to = llmOrigin(nextUrl);
  if (!from || !to || from === to) return { clear: false, notice: '' };
  return {
    clear: true,
    notice: `接口地址域名已从 ${from} 变为 ${to}。为避免把原服务的密钥发送到新地址，已清空 API Key，请重新填写新服务的密钥。`,
  };
}

/** 保存前就地校验（A3：无效地址/端口/清理天数/空模型名 → 字段级错误，不落盘）。
 *  allowEmptyLlm：向导跳过路径豁免「地址/模型为空」（用户明确声明暂不配置 AI，
 *  完成动作不被空值静默拦截）；非空仍须合法，其余字段照常校验。 */
function validateSettings(s: Settings, opts?: { allowEmptyLlm?: boolean }): Partial<Record<ErrorField, string>> {
  const errors: Partial<Record<ErrorField, string>> = {};
  let u: URL | null = null;
  try {
    u = new URL(s.llmBaseUrl.trim());
  } catch {
    /* 非法地址 */
  }
  if (!u || (u.protocol !== 'https:' && u.protocol !== 'http:')) {
    errors.llmBaseUrl = '请输入有效的 http(s) 接口地址。';
  }
  if (!s.llmModel.trim()) errors.llmModel = '请输入模型名。';
  if (opts?.allowEmptyLlm) {
    if (!s.llmBaseUrl.trim()) delete errors.llmBaseUrl;
    if (!s.llmModel.trim()) delete errors.llmModel;
  }
  const limits = s.llmLimits;
  if (limits) {
    for (const [key] of LIMIT_FIELDS) {
      const value = limits[key];
      if (value === undefined) continue;
      if (!Number.isSafeInteger(value) || value <= 0) {
        errors[key] = '请输入正整数，或留空由书童自动判断。';
      } else if (key !== 'contextWindow' && limits.contextWindow && value > limits.contextWindow) {
        errors[key] = '不能超过上下文总窗口。';
      }
    }
  }
  if (!Number.isInteger(s.restPort) || s.restPort < 1 || s.restPort > 65535) {
    errors.restPort = '端口范围为 1–65535。';
  }
  if (!Number.isInteger(s.sessionRetentionDays) || s.sessionRetentionDays < 1 || s.sessionRetentionDays > 365) {
    errors.sessionRetentionDays = '请填写 1–365 的整数。';
  }
  return errors;
}

/** 限值只绑定到当前服务、协议和模型，改换目标后重用该目标已保存的配置。 */
function limitsForEditedTarget(previous: Settings, next: Settings, original?: ModelProfile): ModelLimits | undefined {
  const baseUrl = next.llmBaseUrl.trim().replace(/\/+$/, '');
  const protocol = next.llmProtocol ?? 'chat-completions';
  const model = next.llmModel.trim();
  if (baseUrl === previous.llmBaseUrl.trim().replace(/\/+$/, '') &&
      protocol === (previous.llmProtocol ?? 'chat-completions') && model === previous.llmModel.trim()) {
    return previous.llmLimits;
  }
  if (baseUrl === original?.baseUrl.trim().replace(/\/+$/, '') && protocol === original.protocol && model === original.model) {
    return original.limits;
  }
  return undefined;
}

/** F4：数据发送范围说明（向导第③步与「AI 模型」分类共用，措辞如实不夸大） */
function DataScope() {
  return (
    <div class="data-scope" data-testid="data-scope">
      <b>数据发送范围</b>
      <ul>
        <li>网页问答会将当前页面的<b>标题、URL、正文摘录</b>或你主动加入的引用与<b>本会话对话历史</b>发送给你配置的 LLM 服务。</li>
        <li>提问时会按需将图片发给所选模型，图片缓存仅保存在本机。连接测试会使用本机生成的随机数字图检测图片识别能力。</li>
        <li>在前台 B 站普通视频页展开面板或累计播放满 60 秒，书童会自动向 B 站预加载弹幕和评论，临时缓存在本机。预加载不调用模型，提问时按需发送相关原文或摘要给模型。</li>
        <li>B 站转笔记：把<b>视频标题与字幕全文</b>发送给 LLM 服务整理为笔记卡片；</li>
        <li>API Key 用于向配置的模型服务鉴权；启用模型配置同步时由浏览器提供同步服务；</li>
        <li>笔记写入仅经本机 127.0.0.1 的 Obsidian Local REST API，不经外网。</li>
      </ul>
    </div>
  );
}

/** 相对时间（F3 验证状态展示） */
function relTime(at: number): string {
  const s = Math.max(1, Math.round((Date.now() - at) / 1000));
  if (s < 60) return '刚刚';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} 分钟前`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} 小时前`;
  return `${Math.round(h / 24)} 天前`;
}

/** 字段组：label + 控件 + 提示 + 就地错误（A3） */
function FieldGroup({
  id,
  label,
  hint,
  error,
  children,
}: {
  id: string;
  label: string;
  hint?: string;
  error?: string;
  children: ComponentChild;
}) {
  return (
    <div class={`field-group${error ? ' has-error' : ''}`}>
      <label class="form-label" for={id}>
        {label}
      </label>
      {children}
      {hint && <p class="hint">{hint}</p>}
      {error && (
        <div class="field-error" role="status">
          {error}
        </div>
      )}
    </div>
  );
}

/** 连接测试结果块（需求 4）：成功/失败都用状态表面色 + 强色文字块，不依赖仅颜色区分，
 *  成功保留「连接成功」明确文字；不添加图标。样式基于 tokens 语义角色就地表达。 */
function TestBanner({ ok, message, testid }: { ok: boolean; message: string; testid?: string }) {
  return (
    <div
      data-testid={testid}
      role="status"
      style={{
        display: 'inline-flex',
        alignItems: 'baseline',
        gap: '8px',
        maxWidth: '100%',
        padding: '7px 12px',
        borderRadius: '8px',
        fontSize: 'var(--ps-font-label)',
        fontWeight: 500,
        lineHeight: 1.6,
        background: ok ? 'var(--ps-status-success-surface)' : 'var(--ps-status-error-surface)',
        color: ok ? 'var(--ps-status-success-strong)' : 'var(--ps-status-error-strong)',
        border: `1px solid ${ok ? 'color-mix(in srgb, var(--ps-status-success-strong) 30%, transparent)' : 'color-mix(in srgb, var(--ps-status-error-strong) 30%, transparent)'}`,
      }}
    >
      <span style={{ overflowWrap: 'anywhere' }}>{message}</span>
    </div>
  );
}

export function App() {
  const [s, setS] = useState<Settings | null>(null);
  const [profiles, setProfiles] = useState<ModelProfile[]>([]);
  const [profileId, setProfileId] = useState('');
  const [activeProfileId, setActiveProfileId] = useState<string | undefined>();
  const [profileName, setProfileName] = useState('');
  const [profileProvider, setProfileProvider] = useState('自定义');
  const [profileOriginal, setProfileOriginal] = useState<ModelProfile | undefined>();
  const [syncModels, setSyncModels] = useState(true);
  const [storedSyncModels, setStoredSyncModels] = useState(true);
  const [syncPendingConsent, setSyncPendingConsent] = useState(false);
  const [modelNotice, setModelNotice] = useState('');
  const [deletingProfileId, setDeletingProfileId] = useState('');
  const [replacementId, setReplacementId] = useState('');
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const [modelLink, setModelLink] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState('');
  const [verify, setVerify] = useState<VerifyState>({});
  const [wizardStep, setWizardStep] = useState(0); // 0=常规页 1/2/3=向导步骤
  const [wizardError, setWizardError] = useState(''); // 向导完成失败的就地反馈（不再静默）
  // 向导「下一步」自动测试进行中（防重复点击；按钮转「正在测试连接…」）
  const [wizardBusy, setWizardBusy] = useState<'llm' | 'rest' | null>(null);
  const [test, setTest] = useState<TestState>({ phase: 'idle' });
  const [llmTest, setLlmTest] = useState<{ phase: 'idle' | 'testing' } | { phase: 'ok' | 'fail'; message: string }>({ phase: 'idle' });
  const [save, setSave] = useState<SaveState>({ phase: 'idle' });
  const [llmKeyFp, setLlmKeyFp] = useState<KeyFp | null>(null);
  const [restKeyFp, setRestKeyFp] = useState<KeyFp | null>(null);
  // A3：当前分类 + 字段级校验错误
  const [active, setActive] = useState<CategoryId>('model');
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<ErrorField, string>>>({});
  // ---- 厂家／套餐 × 协议 × URL × 模型 联动状态（需求 2/7/8） ----
  const [planSel, setPlanSel] = useState<PlanSel | null>(null);
  const [planSource, setPlanSource] = useState<'none' | 'user' | 'detected'>('none');
  const [detectedProvider, setDetectedProvider] = useState<string | null>(null);
  const [urlSource, setUrlSource] = useState<UrlSource>('empty');
  const [keyNotice, setKeyNotice] = useState('');
  // 需求 6：丢弃未保存修改确认层；需求 10：配置列表折叠
  const [discardConfirm, setDiscardConfirm] = useState<{ desc: string; run: () => void } | null>(null);
  const [showAllProfiles, setShowAllProfiles] = useState(false);
  // 本轮：卡片级连接测试结果（profileId → 状态），多卡可各自独立测试
  const [cardTests, setCardTests] = useState<Record<string, CardTestState>>({});
  // 常规页是否回填了向导跳过转来的遗留草稿（见下方「遗留草稿收尾」effect；不用 state：只供 effect 读取）
  const leftoverDraftRef = useRef(false);

  // 确认层打开时先聚焦「取消」（DESIGN.md「返回与焦点」）；autoFocus 在动态插入时不可靠，显式聚焦。
  // 先删后弃的顺序：丢弃确认层叠放在删除确认层之上时，焦点最终落在丢弃层的「取消」。
  // r7 撤销 S1-13 的 preventScroll 补丁：旧 inline 确认组在页面流内，聚焦会把视口拉离卡片；
  // 删除确认已弹层化（fixed 覆盖层，见删除确认层），focus 不产生滚动，补丁不再需要
  useEffect(() => {
    if (deletingProfileId) (document.querySelector('[data-testid=profile-delete-cancel]') as HTMLElement | null)?.focus();
    if (discardConfirm) (document.querySelector('[data-testid=btn-discard-cancel]') as HTMLElement | null)?.focus();
  }, [discardConfirm, deletingProfileId]);

  useEffect(() => {
    (async () => {
      let v = await getSettings();
      try {
        await initializeModelProfiles(v);
        const modelState = await getModelProfiles();
        setProfiles(modelState.profiles);
        setSyncModels(modelState.sync || !!modelState.pendingConsent);
        setStoredSyncModels(modelState.sync);
        setSyncPendingConsent(!!modelState.pendingConsent);
        setActiveProfileId(modelState.activeId);
        // 显式编辑（本轮）：打开/刷新页面表单不再自动载入当前使用配置——保持「新建」空状态；
        // 修改已有配置须经卡片「编辑」。已保存配置与迁移数据不动（保存时空表单不清 AI 字段，
        // 见 persistSettings 的保留逻辑）。
      } catch (e) {
        setModelNotice(`模型配置迁移失败，原有设置仍在本机：${e instanceof Error ? e.message : String(e)}`);
      }
      // 指纹先于 setS 就绪，避免首帧用旧指纹闪现错误的验证状态（基于存储值计算）
      const [llmFp, restFp] = await Promise.all([
        keyFingerprint(v.llmApiKey),
        keyFingerprint(v.restApiKey),
      ]);
      setLlmKeyFp({ key: v.llmApiKey, fp: llmFp });
      setRestKeyFp({ key: v.restApiKey, fp: restFp });
      const done = await isWizardDone();
      // F1 判定用存储值（而非空表单），已配置但未走完向导的老用户不会被误带回向导。
      // 向导草稿（ps.wizardDraft）含 API Key，仅存本机 chrome.storage.local，不进 sync。
      // 未完成向导且存在草稿时同样回向导：第①步通过后已有模型配置，重开页面应回到离开时的步骤继续
      const draft = await getWizardDraft();
      const enteringWizard = entersWizard(done, !!v.llmApiKey.trim(), draft);
      const dLlm = enteringWizard ? draft?.llm : undefined;
      // 常规页遗留草稿：跳过第①步完成向导时未测试通过的 AI 字段（见 finishWizard）——
      // 回填到「AI 模型」表单作为未保存修改，不必重填；保存或丢弃修改时清除
      const leftoverLlm = !enteringWizard ? draft?.llm : undefined;
      const leftoverFilled =
        !!leftoverLlm && !!(leftoverLlm.baseUrl.trim() || leftoverLlm.apiKey.trim() || leftoverLlm.model.trim());
      leftoverDraftRef.current = leftoverFilled;
      const restoredLlm = dLlm || (leftoverFilled ? leftoverLlm : undefined);
      // 表单：非 AI 字段取存储值；AI 字段为空 + 协议默认 = 新建态（有草稿时回填草稿值）。
      // 快照同帧对齐，保证「打开页面即干净」（无未保存修改标记），丢弃修改也回到这个空态；
      // 例外：常规页回填的遗留草稿是「未保存修改」——快照对齐到 AI 字段为空的已落盘态
      const form: Settings = restoredLlm
        ? { ...v, llmBaseUrl: restoredLlm.baseUrl, llmApiKey: restoredLlm.apiKey, llmModel: restoredLlm.model, llmProtocol: restoredLlm.protocol ?? 'chat-completions', llmLimits: undefined }
        : { ...v, llmBaseUrl: '', llmApiKey: '', llmModel: '', llmProtocol: 'chat-completions', llmLimits: undefined };
      if (draft?.rest && enteringWizard) {
        form.restPort = draft.rest.port;
        form.restApiKey = draft.rest.apiKey;
      }
      setS(form);
      setSnapshot(JSON.stringify(leftoverFilled ? { ...form, llmBaseUrl: '', llmApiKey: '', llmModel: '', llmProtocol: 'chat-completions' } : form));
      if (restoredLlm?.planSel && restoredLlm.planSource === 'user') {
        // 用户显式选择的套餐原样恢复（下拉当前值与字段一致）；识别态经 loadPresetState 重推
        setPlanSel(restoredLlm.planSel); setPlanSource('user'); setUrlSource(restoredLlm.urlSource ?? 'preset'); setKeyNotice('');
      } else {
        loadPresetState(form.llmBaseUrl, form.llmProtocol ?? 'chat-completions');
      }
      setVerify(await getVerifyState());
      // 恢复到草稿记录的步骤（无草稿或异常值回第①步；第②③步通过时各留一条步骤记录）
      const target = new URLSearchParams(location.search).get('model');
      if (enteringWizard) setWizardStep(target === null ? wizardStepFromDraft(draft) : 1);
      setModelLink(target);
    })();
  }, []);

  // key 变化 → 重算指纹（含清空/换 key；异步就绪前展示层按 key 不一致先判"待重新验证"）
  useEffect(() => {
    const key = s?.llmApiKey ?? '';
    let alive = true;
    void keyFingerprint(key).then((fp) => {
      if (alive) setLlmKeyFp({ key, fp });
    });
    return () => {
      alive = false;
    };
  }, [s?.llmApiKey]);

  useEffect(() => {
    const key = s?.restApiKey ?? '';
    let alive = true;
    void keyFingerprint(key).then((fp) => {
      if (alive) setRestKeyFp({ key, fp });
    });
    return () => {
      alive = false;
    };
  }, [s?.restApiKey]);

  // 向导态（步骤①②）草稿已自动暂存，关闭页面不存在「未保存」丢失风险：dirty 恒 false，
  // 不触发 beforeunload 警示（本轮）；常规页（wizardStep=0）的脏判定语义不变
  const dirty = wizardStep === 0 && !!s && (JSON.stringify(s) !== snapshot || (profileId !== '' && profileName !== (profileOriginal?.name ?? '')) || syncModels !== storedSyncModels || syncPendingConsent);
  useEffect(() => {
    if (modelLink === null || !s) return;
    setModelLink(null);
    const target = profiles.find(p => p.id === modelLink);
    if (wizardStep) {
      // 向导保留已填写的字段；修复已启用模型时可进入常规编辑页，避免重复创建配置。
      if (target && !s.llmApiKey && !s.llmBaseUrl && !s.llmModel) {
        setWizardStep(0);
        editProfile(target);
      } else setTimeout(() => focusModelForm('preset'), 0);
    } else if (target && !dirty) editProfile(target);
    else if (dirty) setModelNotice('已保留尚未保存的修改。请先完成当前编辑，再选择要修改的模型。');
    else if (modelLink) setModelNotice('该模型配置已删除，请选择其他配置或添加新配置。');
    else setTimeout(() => focusModelForm('preset'), 0);
  }, [modelLink, s]);
  /** 显式编辑（本轮）：表单处于「新建且未填任何 AI 字段」状态。
   *  用于：空表单点测试的守卫、保存时保留 ps.settings 既有 AI 字段（空表单语义是
   *  “未在编辑 AI 配置”，不是“清除 AI 配置”）、验证 chip 的空态展示 */
  const formIsPristineNew = !!s && !profileId && !s.llmBaseUrl.trim() && !s.llmApiKey.trim() && !s.llmModel.trim() && !s.llmLimits;

  useEffect(() => {
    const listener = (_changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area !== 'sync') return;
      // 显式编辑（本轮）：远端同步变化只刷新列表与使用状态，不再改写表单（表单是独立的
      // 新建/编辑态）；当前使用配置被其他设备删除时就地提示
      void getModelProfiles().then(state => {
        setProfiles(state.profiles); setActiveProfileId(state.activeId);
        if (activeProfileId && !state.activeId && state.profiles.length > 0) {
          setModelNotice('当前使用的模型配置已从其他设备删除，请在卡片上重新选择。');
        }
      }).catch(() => undefined);
    };
    chrome.storage.onChanged.addListener(listener);
    return () => chrome.storage.onChanged.removeListener(listener);
  }, [activeProfileId]);

  // F3：未保存时关闭页面前警示
  useEffect(() => {
    if (!dirty) return;
    const h = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, [dirty]);

  // 向导草稿自动暂存（本轮）：步骤①存 AI 字段 + 厂家／套餐联动态，步骤②存端口与 Key，
  // 300ms 防抖写 chrome.storage.local（含 API Key，仅本机键 ps.wizardDraft，不进 sync）。
  // 第③步无字段不写；离开向导（完成/常规页）不写。测试通过后的清稿在对应流程显式执行
  useEffect(() => {
    if (!s || wizardStep === 0 || wizardStep === 3) return;
    const t = setTimeout(() => {
      const patch: Parameters<typeof patchWizardDraft>[0] = { step: wizardStep };
      if (wizardStep === 1) {
        patch.llm = {
          baseUrl: s.llmBaseUrl,
          apiKey: s.llmApiKey,
          model: s.llmModel,
          protocol: s.llmProtocol ?? 'chat-completions',
          planSel,
          planSource,
          urlSource,
        };
      } else {
        patch.rest = { port: s.restPort, apiKey: s.restApiKey };
      }
      void patchWizardDraft(patch);
    }, 300);
    return () => clearTimeout(t);
  }, [wizardStep, s?.llmBaseUrl, s?.llmApiKey, s?.llmModel, s?.llmProtocol, s?.restPort, s?.restApiKey, planSel, planSource, urlSource]);

  // 遗留草稿收尾（本轮）：向导跳过转来的未保存 AI 字段，用户在常规页把三个 AI 字段全部手动清空即视为丢弃——
  // 草稿同步清除，否则重开设置页又会从草稿回填（「删了又回来」）。只清一部分不算丢弃（草稿保留）；
  // 「保存设置」「丢弃并继续」两条路径在各自处显式清草稿。
  useEffect(() => {
    if (!leftoverDraftRef.current || !s || wizardStep !== 0) return;
    if (s.llmBaseUrl.trim() || s.llmApiKey.trim() || s.llmModel.trim()) return;
    leftoverDraftRef.current = false;
    void clearWizardDraftPart('llm');
  }, [wizardStep, s?.llmBaseUrl, s?.llmApiKey, s?.llmModel]);

  // 向导反馈随步骤清理：离开第③步（含失败后返回修正步骤）即清除上次错误
  useEffect(() => {
    if (wizardStep !== 3) setWizardError('');
  }, [wizardStep]);

  if (!s) return <div class="page-loading">加载设置中…</div>;

  const patch = (p: Partial<Settings>) => {
    if (s) setS({ ...s, ...p });
    // 相关字段变化 → 验证状态转"待重新验证"由展示层按 verify 记录与当前字段比对得出
  };

  /** A3：修改字段即清除该字段的就地错误；连接参数变化即清除旧测试结果（需求 4） */
  function patchField<K extends keyof Settings>(key: K, value: Settings[K]) {
    if (key === 'llmBaseUrl' || key === 'llmModel' || key === 'llmApiKey' || key === 'llmProtocol') setLlmTest({ phase: 'idle' });
    setS((prev) => {
      if (!prev) return prev;
      const next = { ...prev, [key]: value };
      if (key === 'llmModel') next.llmLimits = limitsForEditedTarget(prev, next, profileOriginal);
      return next;
    });
    setFieldErrors((prev) => {
      if (key === 'llmLimits' || key === 'llmModel') {
        const { contextWindow, maxInputTokens, maxOutputTokens, ...rest } = prev;
        if (key === 'llmModel') delete rest.llmModel;
        return rest;
      }
      if (prev[key as ErrorField] === undefined) return prev;
      const next = { ...prev };
      delete next[key as ErrorField];
      return next;
    });
  }

  function setModelTarget(next: Settings) {
    if (!s) return;
    const limits = limitsForEditedTarget(s, next, profileOriginal);
    setS({ ...next, llmLimits: limits });
    if (limits !== s.llmLimits) {
      setFieldErrors(({ contextWindow, maxInputTokens, maxOutputTokens, ...rest }) => rest);
    }
  }

  /** 限值字段逐项更新（A3）：只清除当前字段的就地错误；三项全部留空时收敛回未自定义。
   *  type="number" 对无效输入（如 "1e"、"1."）与清空同样返回空串——按「留空」处理交回
   *  自动判断；可解析但非法的值（小数/负数/0/超精度大数）先如实存入，
   *  由保存时 validateSettings 就地拦截、展开 #model-limit-settings 并聚焦该字段。 */
  function updateModelLimitField(key: LimitField, value: number | undefined) {
    if (!s) return;
    const next: ModelLimits = { ...s.llmLimits };
    if (value === undefined) delete next[key];
    else next[key] = value;
    const limits = Object.keys(next).length ? next : undefined;
    setS((prev) => (prev ? { ...prev, llmLimits: limits } : prev));
    setFieldErrors((prev) => {
      if (prev[key] === undefined) return prev;
      const rest = { ...prev };
      delete rest[key];
      return rest;
    });
  }

  /** 依据 URL+协议（及可选 provider 提示）重推厂家／套餐选择状态。
   *  载入已保存配置、远端同步、丢弃修改后调用，保证选择状态与字段一致（需求 2）。
   *  入口命中但套餐不唯一时只识别厂家，不猜套餐（需求 8）。 */
  function loadPresetState(baseUrl: string, protocol: LlmProtocol, providerHint?: string) {
    setKeyNotice('');
    const url = baseUrl.trim();
    if (!url) {
      setPlanSel(null); setPlanSource('none'); setDetectedProvider(null); setUrlSource('empty');
      return;
    }
    const m = matchPresetByUrl(url);
    if (!m) {
      setPlanSel(null); setPlanSource('none'); setDetectedProvider(null); setUrlSource('manual');
      return;
    }
    const matching = m.presets.filter((p) => p.protocol === protocol);
    const labels = [...new Set(matching.map((p) => p.label))];
    setUrlSource('preset');
    if (labels.length === 1) {
      setPlanSel({ provider: matching[0].provider, label: labels[0] });
      setPlanSource('detected');
      setDetectedProvider(null);
      return;
    }
    const hintMatch = providerHint ? matching.filter((p) => p.provider === providerHint) : [];
    const hintLabels = [...new Set(hintMatch.map((p) => p.label))];
    if (hintLabels.length === 1) {
      setPlanSel({ provider: hintMatch[0].provider, label: hintLabels[0] });
      setPlanSource('detected');
      setDetectedProvider(null);
    } else {
      setPlanSel(null);
      setPlanSource('detected');
      setDetectedProvider(m.provider);
    }
  }

  /** 需求 6：带未保存修改时先经丢弃确认层；确认后丢弃并继续，取消留在原地 */
  function withDirtyGuard(run: () => void, intent: string) {
    if (!dirty) {
      run();
      return;
    }
    setDiscardConfirm({
      desc: `当前有未保存的修改。${intent}将丢弃这些修改且无法自动恢复；取消则留在原地。`,
      run: () => {
        discardChanges();
        run();
      },
    });
  }

  /** 需求 6：丢弃修改（回进入当前编辑态时的快照）。原「撤销」按钮已移除，仅由丢弃确认层触发 */
  function discardChanges() {
    const base = JSON.parse(snapshot) as Settings;
    setS(base);
    setProfileName(profileOriginal?.name ?? '');
    setProfileProvider(profileOriginal?.provider ?? '自定义');
    setSyncModels(storedSyncModels || syncPendingConsent);
    setFieldErrors({});
    setSave({ phase: 'idle' });
    setKeyNotice('');
    loadPresetState(base.llmBaseUrl, base.llmProtocol ?? 'chat-completions', profileOriginal?.provider);
    // 常规页遗留的向导第①步草稿一并清除，避免丢弃后刷新又回填回来
    leftoverDraftRef.current = false;
    void clearWizardDraftPart('llm');
  }

  /** 交互微调（r6 引入，r7 修正落点；0.4.4 支持新建态首字段）：编辑/新建落地后把视口滚到
   *  表单区并聚焦首个字段，消除点击卡片「编辑」/「添加模型配置」后表单状态变化在视口外的问题。
   *  0.4.4：新建态不渲染「配置名称」，首字段是厂家／套餐下拉（target='preset'）；
   *  编辑态首字段仍是配置名称（target='name'）。
   *  r7：吸顶顶栏（.opt-topbar，高 50px）会盖住 scrollIntoView block:'start' 的落点
   *  （输入框顶到视口 0 被横条整个遮挡），改为手动 scrollTo——
   *  锚点优先取表单正上方的引导行（「添加」场景 modelNotice「请选择厂家…」紧邻
   *  首字段 field-group 上方，用户要求引导行一并完整可见；该行不渲染时回退
   *  首字段 field-group 整行 = 标签+输入框）；偏移 = 顶栏 50px + 呼吸间距
   *  24px（--ps-space-6）= 74px，保证「标签/提示行 top ≥ 顶栏底 50px」不被遮挡。
   *  光标仍聚焦输入框（preventScroll）；prefers-reduced-motion 时瞬时跳转。
   *  0.4.4：两条路径都延迟到渲染提交后执行（setTimeout 0）——新建态会移除「配置名称」行、
   *  追加引导行；从新建态进入编辑态时「配置名称」行此时才插入 DOM。同步执行读到的是
   *  旧布局（目标行尚未出现/尚未移除），落点错位或直接找不到目标。
   *  调用点均在 withDirtyGuard 的实际执行路径内（丢弃确认层「确认」之后才发生，取消不滚动） */
  function focusModelForm(target: 'name' | 'preset' = 'name') {
    const input = document.getElementById(target === 'preset' ? 'model-preset' : 'setting-modelName');
    if (!input) return;
    const group = input.closest('.field-group');
    const notice = document.querySelector('[data-testid=model-notice]');
    const anchor =
      notice instanceof HTMLElement && notice.offsetParent !== null
        ? notice
        : group instanceof HTMLElement
          ? group
          : null;
    if (anchor) {
      const top = anchor.getBoundingClientRect().top + window.scrollY - (50 + 24);
      const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      window.scrollTo({ top: Math.max(top, 0), behavior: reduceMotion ? 'auto' : 'smooth' });
    }
    input.focus({ preventScroll: true });
  }

  function editProfile(p: ModelProfile) {
    const next = settingsFromProfile(JSON.parse(snapshot) as Settings, p);
    setS(next); setSnapshot(JSON.stringify(next)); setProfileId(p.id); setProfileName(p.name);
    setProfileProvider(p.provider); setProfileOriginal(p); setLlmTest({ phase: 'idle' });
    setKeyNotice('');
    loadPresetState(p.baseUrl, p.protocol, p.provider);
    setTimeout(() => focusModelForm('name'), 0);
  }

  /** 显式编辑（本轮）：「切换」仅改使用状态——不载入表单、不清空用户可能正在进行的输入。
   *  AI 字段的使用状态真源是 activeId（getSettings 从当前使用档案派生 llm 字段），
   *  切换即改 activeId；已启动调用在开始时已取得设置快照，不受影响 */
  async function activateProfile(p: ModelProfile) {
    const origin = llmOrigin(p.baseUrl);
    try {
      if (origin && origin !== 'http://127.0.0.1' && !(await chrome.permissions.contains({ origins: [origin + '/*'] }))) {
        if (!(await chrome.permissions.request({ origins: [origin + '/*'] }))) {
          setModelNotice('未授予模型服务访问权限，请允许后重试。'); return;
        }
      }
      await setActiveModelProfile(p.id);
      setActiveProfileId(p.id);
      await refreshProfiles();
      setModelNotice(`已切换到 ${p.name}`);
    } catch (e) { setModelNotice(`切换失败：${e instanceof Error ? e.message : String(e)}`); }
  }

  async function removeProfile(p: ModelProfile) {
    if (deleteBusy) return;
    const replacement = activeProfileId === p.id ? profiles.find(item => item.id === replacementId) : undefined;
    setDeleteBusy(true);
    setDeleteError('');
    try {
      if (replacement) {
        const origin = llmOrigin(replacement.baseUrl);
        if (!origin || (origin !== 'http://127.0.0.1' &&
            !await chrome.permissions.contains({ origins: [origin + '/*'] }) &&
            !await chrome.permissions.request({ origins: [origin + '/*'] }))) {
          throw new Error('无法访问替代模型，请授权或选择其他配置。');
        }
      }
      await deleteModelProfile(p.id, replacement?.id);
      await refreshProfiles();
      setModelNotice(replacement ? `配置已删除，已切换到「${replacement.name}」。` : '配置已删除');
      setDeletingProfileId('');
    } catch (e) { setDeleteError(`删除失败：${e instanceof Error ? e.message : String(e)}`); }
    finally { setDeleteBusy(false); }
  }

  function changeModelSync(enabled: boolean) { setSyncModels(enabled); }

  /** 回到「新建」空表单态（显式编辑）：AI 字段清空、协议回默认，其余字段保持当前值；
   *  快照同帧对齐（新态即干净态）。打开页面/向导落地/「添加模型配置」共用 */
  function resetFormToNew() {
    // 常规页已通过丢弃确认，不能把闭包里的未保存键位带进新快照。
    const base = wizardStep !== 0 && s ? s : (JSON.parse(snapshot) as Settings);
    const form: Settings = { ...base, llmApiKey: '', llmBaseUrl: '', llmModel: '', llmProtocol: 'chat-completions', llmLimits: undefined };
    setS(form); setSnapshot(JSON.stringify(form));
    setProfileId(''); setProfileName(''); setProfileProvider('自定义'); setProfileOriginal(undefined);
    setLlmTest({ phase: 'idle' });
    setFieldErrors({});
    setKeyNotice('');
    setPlanSel(null); setPlanSource('none'); setDetectedProvider(null); setUrlSource('empty');
  }

  /** 新建配置（需求 1）：URL 与模型名初始为空，不默认填入任何厂家或模型。
   *  0.4.4：新建态不渲染「配置名称」，落点与聚焦为厂家／套餐下拉 */
  function startNewProfile() {
    if (profiles.length >= 20) { setModelNotice('最多保存 20 份配置，请先删除一份。'); return; }
    resetFormToNew();
    setSave({ phase: 'idle' });
    setModelNotice('请选择厂家或手动填写，完成后点击保存设置。');
    setTimeout(() => focusModelForm('preset'), 0);
  }

  /** 需求 7/8：厂家／套餐下拉。选择后填协议与预设 URL；用户已手填 URL 时保留手填值并提供「使用预设地址」 */
  function onPickPlan(key: string) {
    if (!s) return;
    if (!key) {
      // 显式选回「自定义」：清空选择，字段保持现状
      setPlanSel(null); setPlanSource('none'); setDetectedProvider(null);
      setUrlSource(s.llmBaseUrl.trim() ? 'manual' : 'empty');
      return;
    }
    const sep = key.indexOf('|');
    const provider = key.slice(0, sep);
    const label = key.slice(sep + 1);
    if (!label) return; // 「已识别，请选择套餐」占位项：不改变状态
    const protos = planProtocols(provider, label);
    if (!protos.length) return;
    const cur = (s.llmProtocol ?? 'chat-completions') as LlmProtocol;
    const proto = protos.includes(cur) ? cur : protos[0];
    const preset = presetForPlan(provider, label, proto);
    if (!preset) return;
    const keepManual = urlSource === 'manual' && !!s.llmBaseUrl.trim();
    const newUrl = keepManual ? s.llmBaseUrl : preset.baseUrl;
    const next: Settings = { ...s, llmProtocol: proto };
    if (!keepManual) next.llmBaseUrl = preset.baseUrl;
    // 模型：不在新候选集时清空，避免把上一厂家的模型名带入（候选列表立即可选）
    const model = next.llmModel.trim();
    if (model && !modelCandidates(newUrl, proto).includes(model)) next.llmModel = '';
    // 域名守卫：换厂家导致地址域名变化且 Key 非空 → 清空密钥并就地说明
    const guard = keyDomainGuard(s.llmBaseUrl, newUrl, next.llmApiKey);
    if (guard.clear) {
      next.llmApiKey = '';
      setKeyNotice(guard.notice);
    } else if (llmOrigin(s.llmBaseUrl) !== llmOrigin(newUrl)) {
      setKeyNotice('');
    }
    setModelTarget(next);
    setPlanSel({ provider, label }); setPlanSource('user'); setDetectedProvider(null);
    setUrlSource(keepManual ? 'manual' : 'preset');
    // 0.4.4：不再把套餐标签自动填进「配置名称」——新建态该字段已不渲染，名称由保存时的
    // autoProfileName 按下拉当前所示套餐生成（换套餐即跟最新选择，不会停留在旧套餐）；
    // 编辑态名称框总有值（载入档案名），原「仅留空时填充」分支实际不会触发
    setLlmTest({ phase: 'idle' });
  }

  /** 需求 8：Base URL 手动输入。命中预设入口时识别厂家／套餐与协议（多套餐同入口只识别确定部分）；
   *  未命中保留自定义地址；识别来源的套餐随之清除，用户显式选择的套餐保留。 */
  function onUrlInput(value: string) {
    if (!s) return;
    const next: Settings = { ...s, llmBaseUrl: value };
    // 域名守卫（手输换域名同样不得带 Key）
    const guard = keyDomainGuard(s.llmBaseUrl, value, s.llmApiKey);
    if (guard.clear) {
      next.llmApiKey = '';
      setKeyNotice(guard.notice);
    }
    const m = matchPresetByUrl(value);
    if (m) {
      const labels = [...new Set(m.presets.map((p) => p.label))];
      const protos = [...new Set(m.presets.map((p) => p.protocol))];
      const cur = (s.llmProtocol ?? 'chat-completions') as LlmProtocol;
      // 协议：入口命中预设的协议唯一时随识别；多协议共用入口且当前协议可用时保留当前选择
      const proto = protos.includes(cur) ? cur : m.protocol;
      next.llmProtocol = proto;
      if (labels.length === 1) {
        setPlanSel({ provider: m.provider, label: labels[0] });
        setDetectedProvider(null);
      } else {
        setPlanSel(null);
        setDetectedProvider(m.provider);
      }
      setPlanSource('detected');
      setUrlSource('preset');
    } else {
      // 未命中预设：保留为自定义地址；识别来源的套餐回退自定义，用户显式选择的套餐保留
      if (planSource === 'detected') {
        setPlanSel(null); setDetectedProvider(null); setPlanSource('none');
      }
      setUrlSource('manual');
    }
    setModelTarget(next);
    setLlmTest({ phase: 'idle' });
  }

  /** 需求 8：协议切换。仅当当前 URL 是预设来源时随套餐更新 URL；手填 URL 受保护不动 */
  function onProtocolChange(proto: LlmProtocol) {
    if (!s) return;
    const next: Settings = { ...s, llmProtocol: proto };
    let newUrl = s.llmBaseUrl;
    if (planSel && urlSource === 'preset') {
      const preset = presetForPlan(planSel.provider, planSel.label, proto);
      if (preset) {
        newUrl = preset.baseUrl;
        next.llmBaseUrl = preset.baseUrl;
      }
    }
    const guard = keyDomainGuard(s.llmBaseUrl, newUrl, s.llmApiKey);
    if (guard.clear) {
      next.llmApiKey = '';
      setKeyNotice(guard.notice);
    }
    setModelTarget(next);
    setLlmTest({ phase: 'idle' });
  }

  /** 需求 8：手填 URL 后的「使用预设地址」：以当前所选套餐/协议的预设地址替换 */
  function usePresetUrl() {
    if (!s || !planSel) return;
    const preset = presetForPlan(planSel.provider, planSel.label, (s.llmProtocol ?? 'chat-completions') as LlmProtocol);
    if (!preset) return;
    const next: Settings = { ...s, llmBaseUrl: preset.baseUrl };
    const guard = keyDomainGuard(s.llmBaseUrl, preset.baseUrl, s.llmApiKey);
    if (guard.clear) {
      next.llmApiKey = '';
      setKeyNotice(guard.notice);
    }
    setModelTarget(next);
    setUrlSource('preset');
    setLlmTest({ phase: 'idle' });
  }

  /** LLM 连接测试核心（表单当前值）：结果写 llmTest + verifyState，返回是否通过。
   *  「测试模型连接」按钮（onTestLlm）与向导「下一步」自动测试共用。
   *  自定义域名权限申请限时等待——无头或无人应答的权限气泡 Promise 可能永不 settle，
   *  10s 超时按未授予继续并给出明确失败提示（处理方式与 persistSettings 一致，不挂死）。
   *  sendMessage 失败（SW 未就绪等）同样落失败提示，不抛未处理异常。 */
  async function runLlmTest(): Promise<boolean> {
    if (!s) return false;
    setLlmTest({ phase: 'testing' });
    const origin = llmOrigin(s.llmBaseUrl);
    if (origin && origin !== 'http://127.0.0.1') {
      try {
        const allowed = await chrome.permissions.contains({ origins: [origin + '/*'] }) || await Promise.race([
          chrome.permissions.request({ origins: [origin + '/*'] }),
          new Promise<boolean>((res) => setTimeout(() => res(false), 10000)),
        ]);
        if (!allowed) { setLlmTest({ phase: 'fail', message: '未授予模型服务访问权限' }); return false; }
      } catch { setLlmTest({ phase: 'fail', message: '无法申请模型服务访问权限' }); return false; }
    }
    try {
      const r = (await chrome.runtime.sendMessage({ type: 'llm.test', settings: s })) as {
        ok: boolean;
        message: string;
      };
      setLlmTest({ phase: r?.ok ? 'ok' : 'fail', message: r?.message ?? '测试失败' });
      // F3：验证结果持久化（记录当时的 baseUrl/model/key 指纹）。
      // 失败同样记录——旧的成功状态不能代表刚刚失败测试后的连接状况。
      const next = {
        llm: {
          at: Date.now(),
          ok: !!r?.ok,
          baseUrl: s.llmBaseUrl.trim(),
          model: s.llmModel.trim(),
          protocol: s.llmProtocol ?? 'chat-completions',
          apiKeyFp: await keyFingerprint(s.llmApiKey),
        },
      };
      await setVerifyState(next);
      setVerify((v) => ({ ...v, ...next }));
      return !!r?.ok;
    } catch (e) {
      setLlmTest({ phase: 'fail', message: e instanceof Error ? e.message : String(e) });
      return false;
    }
  }

  async function onTestLlm() {
    if (!s || llmTest.phase === 'testing') return;
    // 显式编辑（本轮）：空表单（新建且未填）点测试不发请求，如实提示——
    // 测试永远基于表单当前值，编辑已有配置须经卡片「编辑」载入
    if (formIsPristineNew) {
      setLlmTest({ phase: 'fail', message: '请先填写接口信息，或在卡片上点「编辑」载入一份已有配置' });
      return;
    }
    await runLlmTest();
  }

  /** 本轮：卡片级连接测试——对该份已保存配置直接发起测试。
   *  不载入表单、不改使用状态、不影响表单测试状态；测试中防重复。
   *  自定义域名权限走既有 contains/request 链路，拒绝时如实显示失败。 */
  async function testProfileCard(p: ModelProfile) {
    if (cardTests[p.id]?.phase === 'testing') return;
    setCardTests((m) => ({ ...m, [p.id]: { phase: 'testing' } }));
    const conn = settingsFromProfile(DEFAULT_SETTINGS, p);
    const origin = llmOrigin(conn.llmBaseUrl);
    if (origin && origin !== 'http://127.0.0.1') {
      try {
        const allowed = await chrome.permissions.contains({ origins: [origin + '/*'] }) || await chrome.permissions.request({ origins: [origin + '/*'] });
        if (!allowed) {
          setCardTests((m) => ({ ...m, [p.id]: { phase: 'fail', message: '未授予模型服务访问权限' } }));
          return;
        }
      } catch {
        setCardTests((m) => ({ ...m, [p.id]: { phase: 'fail', message: '无法申请模型服务访问权限' } }));
        return;
      }
    }
    try {
      const r = (await chrome.runtime.sendMessage({ type: 'llm.test', settings: conn })) as { ok: boolean; message: string };
      setCardTests((m) => (m[p.id]?.phase === 'testing'
        ? { ...m, [p.id]: r?.ok ? { phase: 'ok', message: r.message ?? '连接成功' } : { phase: 'fail', message: r?.message ?? '测试失败' } }
        : m));
    } catch (e) {
      setCardTests((m) => (m[p.id]?.phase === 'testing'
        ? { ...m, [p.id]: { phase: 'fail', message: e instanceof Error ? e.message : String(e) } }
        : m));
    }
  }

  /** 该配置被保存/修改后清除其卡片上的旧测试结果（避免陈旧结果误导） */
  function clearCardTest(profileKey: string) {
    setCardTests((m) => {
      if (!m[profileKey]) return m;
      const next = { ...m };
      delete next[profileKey];
      return next;
    });
  }

  /** REST 连接测试核心（表单当前值）：结果写 test + verifyState，返回是否通过。
   *  「测试知识库连接」按钮（onTestConnection）与向导第②步「下一步」自动测试共用 */
  async function runRestTest(): Promise<boolean> {
    if (!s) return false;
    setTest({ phase: 'testing' });
    const conn = { baseUrl: `http://127.0.0.1:${s.restPort || 27123}`, apiKey: s.restApiKey };
    const r = await probeRest(conn);
    if (r.ok) {
      setTest({ phase: 'ok', message: '连接成功：Local REST API 工作正常' });
    } else {
      setTest({ phase: 'fail', kind: r.kind, message: r.message });
    }
    // F3：成功/失败都记录当时配置（端口 + key 指纹），失败结果同样只对当时配置有效
    const next = {
      rest: { at: Date.now(), ok: r.ok, port: s.restPort || 27123, apiKeyFp: await keyFingerprint(s.restApiKey) },
    };
    await setVerifyState(next);
    setVerify((v) => ({ ...v, ...next }));
    return r.ok;
  }

  async function onTestConnection() {
    if (!s || test.phase === 'testing') return;
    await runRestTest();
  }

  /** 保存（A3：先就地校验并定位；被拒/异常不阻断其余保存）。
   *  opts.allowEmptyLlm：向导跳过路径豁免空 AI 字段（语义见 validateSettings）。
   *  opts.skipLlmProfile：向导跳过第①步但表单留有未测试 AI 字段时，不建模型配置卡片，
   *  也不申请该域权限（由 finishWizard 将其作为常规页未保存修改保留）。
   *  显式编辑（本轮）：打开页默认空表单（新建未填）时常规保存同样豁免空 AI 字段——
   *  否则只想保存 Obsidian/笔记等分类的用户会被「地址/模型为空」拦下；表单一旦
   *  填写了 AI 字段（非 pristine）仍按完整校验（非空值必须有效）。 */
  async function persistSettings(opts?: { allowEmptyLlm?: boolean; skipLlmProfile?: boolean }): Promise<SaveState> {
    if (!s) return { phase: 'idle' };
    // A3：无效值就地反馈并定位到字段与所属分类，不落盘
    const errors = validateSettings(s, { allowEmptyLlm: opts?.allowEmptyLlm || formIsPristineNew });
    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      const first = ERROR_ORDER.find((k) => errors[k]);
      if (first) {
        if (wizardStep === 0) setActive(FIELD_CATEGORY[first]);
        setTimeout(() => {
          if (LIMIT_FIELDS.some(([key]) => key === first)) {
            const details = document.getElementById('model-limit-settings') as HTMLDetailsElement | null;
            if (details) details.open = true;
          }
          document.getElementById(`setting-${first}`)?.focus();
        }, 60);
      }
      return { phase: 'idle' };
    }
    setFieldErrors({});
    setSave({ phase: 'saving' });
    try {
      let warn: string | null = null;
      const origin = llmOrigin(s.llmBaseUrl);
      if (!opts?.skipLlmProfile && s.llmBaseUrl.trim() && !origin) {
        warn = `Base URL「${s.llmBaseUrl}」不是合法的 http(s) 地址，AI 功能将不可用`;
      } else if (!opts?.skipLlmProfile && s.llmApiKey.trim() && origin && origin !== 'http://127.0.0.1') {
        // 预设域名已在 manifest 安装时授权（contains 即真）；自定义地址运行时申请。
        // 拒绝/异常/无人应答都不阻断其余设置保存。已授权时跳过申请（同源重复保存
        // 不再弹气泡）；未授权时限时等待——无头或无人应答的权限气泡 Promise 可能
        // 永不 settle，超时按未授予继续保存（用户稍后点允许授权依然生效）
        let granted = false;
        try {
          granted = await chrome.permissions.contains({ origins: [origin + '/*'] });
          if (!granted) {
            granted = await Promise.race([
              chrome.permissions.request({ origins: [origin + '/*'] }),
              new Promise<boolean>((res) => setTimeout(() => res(false), 10000)),
            ]);
          }
        } catch {
          granted = false;
        }
        if (!granted) warn = `未授予访问 LLM 服务（${origin}）的权限，AI 功能将不可用，其余设置已保存`;
      }
      const currentModelState = await getModelProfiles();
      if (!syncModels && (currentModelState.sync || currentModelState.pendingConsent)) await setModelSync(false);
      // 新建即启用（本轮）：新建保存成功后切换为使用该配置（无论此前是否有使用中配置）；
      // 编辑已有配置保存不动使用状态。权限警告分支同样是保存成功，一并启用（回执如实说明两件事）。
      let newActiveName: string | null = null;
      if (!opts?.skipLlmProfile && (s.llmApiKey.trim() || profileId)) {
        const isNewProfile = !profileId; // 本次保存走新建路径（profileId 为空）
        const providerName = planSel?.provider ?? detectedProvider ?? (profileProvider.trim() || '自定义');
        // 名称：编辑态用户输入优先；留空/新建态按自动规则（下拉所示套餐 → 套餐标签，否则 →
        // 模型名，截断 30）——与向导第①步同一规则（profile-name.ts）
        const p: ModelProfile = {
          id: profileId || crypto.randomUUID(),
          name: profileName.trim() || autoProfileName({ planSel, model: s.llmModel }),
          provider: providerName,
          protocol: s.llmProtocol ?? 'chat-completions',
          baseUrl: s.llmBaseUrl.trim(),
          apiKey: s.llmApiKey,
          model: s.llmModel.trim(),
          ...(s.llmLimits ? { limits: s.llmLimits } : {}),
        };
        await saveModelProfile(p, profileOriginal);
        // 常规页把遗留的向导第①步草稿正式保存为配置后清掉草稿
        leftoverDraftRef.current = false;
        void clearWizardDraftPart('llm');
        // saveModelProfile 抛错时不会执行到此处（保存失败不启用）
        if (isNewProfile) {
          await setActiveModelProfile(p.id);
          setActiveProfileId(p.id);
          newActiveName = p.name;
        }
        setProfileId(p.id); setProfileName(p.name); setProfileProvider(providerName); setProfileOriginal(p);
      }
      if (syncModels && !(await getModelProfiles()).sync) await setModelSync(true);
      await refreshProfiles();
      // AI 字段不落 ps.settings（setSettings 在模型配置初始化后自动剥离 llm 字段，
      // llm 值由 getSettings 从当前使用档案派生）——空表单保存其他分类不会清掉当前配置
      // 用户可能在录制后改了浏览器命令。写入前重读，只阻止有冲突的键位变更。
      const previous = (JSON.parse(snapshot) as Settings).panelShortcuts;
      const { panelShortcuts, ...otherSettings } = s;
      const before = resolvePanelShortcuts(previous);
      const after = resolvePanelShortcuts(panelShortcuts);
      let shortcutError = '';
      if (PANEL_SHORTCUT_META.some(({ id }) => after[id] && after[id] !== before[id])) {
        try {
          const commands = await chrome.commands.getAll();
          if (!commands.length) throw new Error('未读取到扩展命令');
          const conflict = changedShortcutConflict(before, after, commands);
          if (conflict) {
            shortcutError = conflict.msg;
            setActive('shortcuts');
            requestAnimationFrame(() => document.getElementById(`hk-key-${conflict.id}`)?.focus());
          }
        } catch {
          shortcutError = '无法核对浏览器快捷键，请稍后重试';
        }
      }
      const saveKeys = !shortcutError && JSON.stringify(previous) !== JSON.stringify(panelShortcuts);
      const saved = shortcutError ? { ...s, panelShortcuts: previous } : s;
      const changed = JSON.stringify(saved) !== snapshot;
      if (!shortcutError || changed) await setSettings(saveKeys ? s : otherSettings);
      // 快照跟随表单（空表单态仍是干净态）；被保存/修改的配置清除其卡片上的旧测试结果
      setSnapshot(JSON.stringify(saved));
      if (profileId) clearCardTest(profileId);
      if (shortcutError) {
        const st: SaveState = {
          phase: 'fail',
          message: `快捷键未保存，${shortcutError}。${changed ? '其他设置已保存。' : ''}${warn ?? ''}`,
        };
        setSave(st);
        return st;
      }
      const st: SaveState = warn
        ? { phase: 'fail', message: newActiveName ? `已保存，并已切换为使用中「${newActiveName}」；注意：${warn}` : `已保存，但注意：${warn}` }
        : { phase: 'ok', message: newActiveName ? `已保存，并已切换为使用中「${newActiveName}」` : '设置已保存' };
      setSave(st);
      return st;
    } catch (e) {
      const st: SaveState = { phase: 'fail', message: `保存失败：${e instanceof Error ? e.message : String(e)}` };
      setSave(st);
      return st;
    }
  }

  // ============================ 向导「下一步」自动测试（本轮） ============================
  // 「下一步」始终可点：仅必填项明显为空/非法时就地提示并定位，不进入下一步；
  // 点击后自动测试——通过按各自路径落地（①建卡激活并清稿，②保存设置并清稿），
  // 不通过保留已填内容留在本步并展示失败原因（TestBanner / llm-test-result）。

  /** 向导第①步必填校验（接口地址合法、Key 与模型名非空；常规保存对空 Key 豁免，不共用） */
  function validateWizardLlmFields(): boolean {
    if (!s) return false;
    const errors: Partial<Record<ErrorField, string>> = {};
    let u: URL | null = null;
    try {
      u = new URL(s.llmBaseUrl.trim());
    } catch {
      /* 非法地址 */
    }
    if (!u || (u.protocol !== 'https:' && u.protocol !== 'http:')) {
      errors.llmBaseUrl = '请输入有效的 http(s) 接口地址。';
    }
    if (!s.llmApiKey.trim()) errors.llmApiKey = '请填写模型 API Key。';
    if (!s.llmModel.trim()) errors.llmModel = '请输入模型名。';
    if (Object.keys(errors).length === 0) return true;
    setFieldErrors(errors);
    const first = ERROR_ORDER.find((k) => errors[k]);
    if (first) setTimeout(() => document.getElementById(`setting-${first}`)?.focus(), 60);
    return false;
  }

  /** 步骤①「下一步」：自动测试通过 → 新建模型配置并设为使用中（等同常规页「保存」的新建路径：
   *  名称按自动规则生成，见 profile-name.ts）→ 清空配置填写区 → 清第①步草稿 → 进入第②步 */
  async function wizardNextStep1() {
    if (!s || wizardBusy) return;
    if (!validateWizardLlmFields()) return;
    setWizardBusy('llm');
    const ok = await runLlmTest();
    if (!ok) {
      setWizardBusy(null);
      return; // 失败：不建卡、保留全部已填内容、留在第①步（失败原因已由 TestBanner 展示）
    }
    try {
      const providerName = planSel?.provider ?? detectedProvider ?? (profileProvider.trim() || '自定义');
      // 名称：自动命名（下拉所示套餐 → 套餐标签，否则 → 模型名，截断 30）——与常规页保存
      // 同一规则（profile-name.ts）；向导第①步无名称输入框、profileName 恒空
      const p: ModelProfile = {
        id: crypto.randomUUID(),
        name: autoProfileName({ planSel, model: s.llmModel }),
        provider: providerName,
        protocol: s.llmProtocol ?? 'chat-completions',
        baseUrl: s.llmBaseUrl.trim(),
        apiKey: s.llmApiKey,
        model: s.llmModel.trim(),
      };
      const currentModelState = await getModelProfiles();
      if (!syncModels && (currentModelState.sync || currentModelState.pendingConsent)) await setModelSync(false);
      await saveModelProfile(p);
      // saveModelProfile 抛错时不激活（同 persistSettings 新建路径的失败语义）
      await setActiveModelProfile(p.id);
      setActiveProfileId(p.id);
      if (syncModels && !(await getModelProfiles()).sync) await setModelSync(true);
      await refreshProfiles();
      // AI 字段回到新建空态（等同 resetFormToNew 的 AI 字段部分），快照同帧对齐
      const form: Settings = { ...s, llmBaseUrl: '', llmApiKey: '', llmModel: '', llmProtocol: 'chat-completions' };
      setProfileId(''); setProfileName(''); setProfileProvider('自定义'); setProfileOriginal(undefined);
      setFieldErrors({});
      setLlmTest({ phase: 'idle' });
      setPlanSel(null); setPlanSource('none'); setDetectedProvider(null); setUrlSource('empty');
      setS(form); setSnapshot(JSON.stringify(form));
      setWizardStep(2);
      // 状态更新先行（避免清稿与自动暂存 effect 竞态），再清第①步草稿并记下步骤：
      // 重开页面时凭草稿回到第②步继续（此时已有模型配置，不能被当作老用户跳过向导）
      await clearWizardDraftPart('llm');
      await patchWizardDraft({ step: 2 });
    } catch (e) {
      setLlmTest({ phase: 'fail', message: `保存模型配置失败：${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setWizardBusy(null);
    }
  }

  /** 步骤②「下一步」：自动测试通过 → 保存端口与 Key（setSettings 路径）→ 清第②步草稿 → 进入第③步 */
  async function wizardNextStep2() {
    if (!s || wizardBusy) return;
    if (!Number.isInteger(s.restPort) || s.restPort < 1 || s.restPort > 65535) {
      setFieldErrors({ restPort: '端口范围为 1–65535。' });
      setTimeout(() => document.getElementById('setting-restPort')?.focus(), 60);
      return;
    }
    setFieldErrors({});
    setWizardBusy('rest');
    const ok = await runRestTest();
    if (!ok) {
      setWizardBusy(null);
      return; // 失败：保留已填内容留在第②步，失败提示由 RestFields 展示
    }
    try {
      await setSettings({ restPort: s.restPort, restApiKey: s.restApiKey });
      setWizardStep(3);
      // 清第②步草稿并记下步骤：重开页面时回到第③步「完成」继续（第③步无字段，自动暂存 effect 不写）
      await clearWizardDraftPart('rest');
      await patchWizardDraft({ step: 3 });
    } finally {
      setWizardBusy(null);
    }
  }

  /** F1：向导「开始使用」= 保存 + 标记向导完成。
   *  空地址/模型豁免校验（第①步跳过时用户明确声明暂不配置 AI，完成动作不被空值静默拦截）；
   *  非空值仍须合法。任何失败都就地反馈（wizardError）；字段级错误返回对应向导步骤并定位字段。
   *  0.4.3：步骤①「下一步」通过时已立即建卡并清空 AI 表单，所以走到第③步时表单里仍有 AI 内容
   *  只可能来自跳过第①步——此时不建卡（测试通过才建卡），填写内容作为常规页「AI 模型」表单的
   *  未保存修改保留（草稿同步保留，重开设置页仍可接着填；保存或丢弃修改时清除草稿）。 */
  async function finishWizard() {
    if (!s) return;
    setWizardError('');
    const allowEmptyLlm = true;
    const keepLlmUnsaved = !formIsPristineNew;
    const result = await persistSettings({ allowEmptyLlm, skipLlmProfile: keepLlmUnsaved });
    if (result.phase === 'fail' && !result.message.startsWith('已保存')) {
      setWizardError(result.message); // 保存异常就地反馈
      return;
    }
    if (result.phase === 'ok' || result.phase === 'fail') {
      // ok = 已保存；fail 但以「已保存，但注意」开头 = 已保存且带权限等警示。
      if (keepLlmUnsaved) {
        // AI 字段留在表单（未保存修改）：快照对齐到「AI 字段为空」的已落盘态；
        // 第①步草稿随表单保留，仅清第②步草稿
        setSnapshot(JSON.stringify({ ...s, llmBaseUrl: '', llmApiKey: '', llmModel: '', llmProtocol: 'chat-completions' }));
        leftoverDraftRef.current = true; // 本页后续若把 AI 字段全部手动清空，由「遗留草稿收尾」effect 清草稿
        await clearWizardDraftPart('rest');
        await patchWizardDraft({
          step: 1,
          llm: {
            baseUrl: s.llmBaseUrl,
            apiKey: s.llmApiKey,
            model: s.llmModel,
            protocol: s.llmProtocol ?? 'chat-completions',
            planSel,
            planSource,
            urlSource,
          },
        });
      } else {
        // 显式编辑（本轮）：向导完成落地与直接打开设置页一致——空表单 + 说明行
        resetFormToNew();
        // 完成即清全部向导草稿（步骤①②的暂存内容不再需要）
        await clearWizardDraft();
      }
      await setWizardDone();
      setWizardStep(0);
      return;
    }
    // idle：校验未通过。显示第一条错误，返回字段所属向导步骤并定位（第③步无字段可定位）
    const errors = validateSettings(s, { allowEmptyLlm });
    const first = ERROR_ORDER.find((k) => errors[k]);
    setWizardError(first ? errors[first]! : '存在无效的设置项，请修正后再完成。');
    if (first) {
      const back = first === 'restPort' ? 2 : 1;
      setWizardStep(back);
      void patchWizardDraft({ step: back }); // 草稿步骤号立即对齐（此时关闭页面重开回到出错的步骤）
      setTimeout(() => document.getElementById(`setting-${first}`)?.focus(), 150);
    }
  }

  async function refreshProfiles() {
    const state = await getModelProfiles();
    setProfiles(state.profiles); setActiveProfileId(state.activeId); setSyncModels(state.sync || !!state.pendingConsent); setStoredSyncModels(state.sync); setSyncPendingConsent(!!state.pendingConsent);
    return state;
  }

  // ---- F3 验证状态展示（与当前字段比对，含 API Key 指纹） ----
  // key 比对：指纹缓存须对应当前输入值（否则说明刚修改、异步哈希未就绪）、当前 key 非空、
  // 且与验证时记录的指纹一致。旧记录无 apiKeyFp → 不一致 → 待重新验证（兼容，不报错）。
  const keyMatch = (fp: KeyFp | null, current: string, recorded?: string): boolean =>
    !!fp && fp.key === current && current !== '' && !!recorded && recorded === fp.fp;
  const llmVerified = (() => {
    const v = verify.llm;
    if (!v || !v.ok) return null;
    const same =
      (v.baseUrl ?? '') === s.llmBaseUrl.trim() &&
      (v.model ?? '') === s.llmModel.trim() &&
      (v.protocol ?? 'chat-completions') === (s.llmProtocol ?? 'chat-completions') &&
      keyMatch(llmKeyFp, s.llmApiKey, v.apiKeyFp);
    return same
      ? { stale: false, text: `✓ 已验证 · ${relTime(v.at)}${v.model ? `（${v.model}）` : ''}` }
      : { stale: true, text: '待重新验证（连接参数已修改）' };
  })();
  const restVerified = (() => {
    const v = verify.rest;
    if (!v || !v.ok) return null;
    const same = (v.port ?? 0) === (s.restPort || 27123) && keyMatch(restKeyFp, s.restApiKey, v.apiKeyFp);
    return same
      ? { stale: false, text: `✓ 已验证 · ${relTime(v.at)}` }
      : { stale: true, text: '待重新验证（连接参数已修改）' };
  })();

  /** 分类标题区（含验证状态 chip；未测过显示「尚未测试」，测试失败由测试结果行如实展示） */
  const sectionTitle = (name: string, desc: string, chip?: ComponentChild) => (
    <div class="section-title">
      <div>
        <h1>{name}</h1>
        <p>{desc}</p>
      </div>
      {chip}
    </div>
  );
  // 显式编辑（本轮）：空表单（新建未填）下没有可验证的配置 → 显示「尚未测试」，
  // 不显示「待重新验证」（那是针对已载入配置被修改的语义，空表单没有修改对象）
  const llmChip = formIsPristineNew || !verify.llm ? (
    <span class="verification idle" data-testid="verify-idle-llm">
      尚未测试
    </span>
  ) : llmVerified ? (
    <span class={`verification ${llmVerified.stale ? 'stale' : 'ok'}`} data-testid="verify-llm">
      {llmVerified.text}
    </span>
  ) : null;
  const restChip = !verify.rest ? (
    <span class="verification idle" data-testid="verify-idle-rest">
      尚未测试
    </span>
  ) : restVerified ? (
    <span class={`verification ${restVerified.stale ? 'stale' : 'ok'}`} data-testid="verify-rest">
      {restVerified.text}
    </span>
  ) : null;

  // 顶部保存状态（A3 顶栏）
  const topSaveText = dirty ? '待保存' : save.phase === 'ok' ? '已保存' : '没有未保存的修改';

  // 协议下拉选项（需求 8：仅该厂家／套餐实际支持且已接入的协议）
  const curProto = (s.llmProtocol ?? 'chat-completions') as LlmProtocol;
  let protocolOptions: LlmProtocol[] = planSel
    ? planProtocols(planSel.provider, planSel.label)
    : detectedProvider
      ? protocolsForProvider(detectedProvider)
      : ALL_PROTOCOLS;
  if (!protocolOptions.includes(curProto)) protocolOptions = [...protocolOptions, curProto];
  const modelOptions = modelCandidates(s.llmBaseUrl, curProto);

  // 需求 10：折叠展示。默认最多 3 份；当前使用的配置在折叠时置顶保证可见
  const activeProfile = profiles.find((p) => p.id === activeProfileId);
  const collapsedShown = activeProfile
    ? [activeProfile, ...profiles.filter((p) => p.id !== activeProfile.id)].slice(0, 3)
    : profiles.slice(0, 3);
  const shownProfiles = showAllProfiles || profiles.length <= 3 ? profiles : collapsedShown;
  // r7：删除确认弹层的目标配置（列表刷新后 id 失效时为 undefined，弹层不渲染）
  const deletingProfile = profiles.find((p) => p.id === deletingProfileId);
  const alternatives = deletingProfile && deletingProfileId === activeProfileId ? profiles.filter(p => p.id !== deletingProfileId) : [];
  const badgeStyle = {
    background: 'var(--ps-status-success-surface)',
    color: 'var(--ps-status-success-strong)',
    fontSize: 'var(--ps-font-caption)',
    padding: '2px 9px',
    borderRadius: 'var(--ps-radius-pill)',
    fontWeight: 500,
  } as const;
  const cardAction = (label: string, testid: string, onClick: () => void) => (
    <button type="button" class="small-action" data-testid={testid} onClick={onClick}>
      {label}
    </button>
  );

  // ============================ F1 首次配置向导 ============================
  if (wizardStep > 0) {
    const steps = ['连接 AI', '连接 Obsidian', '完成'];
    return (
      <div class="wiz-shell" data-testid="opt-wizard">
        <header class="wiz-head">
          <Logo size={30} />
          <h1>书童 PageSquire · 首次配置</h1>
          <p>连接模型与笔记库，开始在网页中阅读和记录。</p>
        </header>
        <div class="wiz-steps">
          {steps.map((label, i) => (
            <span key={i} class={`wiz-step${wizardStep === i + 1 ? ' cur' : wizardStep > i + 1 ? ' done' : ''}`}>
              {wizardStep > i + 1 ? '✓' : i + 1}. {label}
            </span>
          ))}
        </div>

        {wizardStep === 1 && (
          <section class="wiz-card">
            <h2>1 · 连接 AI 模型（LLM）</h2>
            <p class="wiz-desc">选择厂家／套餐或手动填写接口信息；点击「下一步」将自动测试连接并通过后保存为当前使用的模型配置。</p>
            <LlmFields
              s={s}
              patchField={patchField}
              errors={fieldErrors}
              llmTest={llmTest}
              onTestLlm={onTestLlm}
              planSel={planSel}
              detectedProvider={detectedProvider}
              urlSource={urlSource}
              keyNotice={keyNotice}
              candidates={modelOptions}
              protocolOptions={protocolOptions}
              onPickPlan={onPickPlan}
              onUrlInput={onUrlInput}
              onProtocolChange={onProtocolChange}
              onUsePresetUrl={usePresetUrl}
            />
            <label><input type="checkbox" checked={syncModels} onChange={e => changeModelSync((e.currentTarget as HTMLInputElement).checked)} /> 通过浏览器同步模型配置（含 API Key）</label>
            <p class="hint">同步由浏览器服务完成，书童不在自己的服务器保存配置。</p>
            <div class="wiz-actions">
              <button
                class="primary"
                data-testid="btn-wizard-next"
                disabled={wizardBusy !== null}
                onClick={() => void wizardNextStep1()}
              >
                {wizardBusy === 'llm' ? '正在测试连接…' : '下一步 →'}
              </button>
              <button
                class="secondary"
                data-testid="btn-wizard-skip-llm"
                disabled={wizardBusy !== null}
                onClick={() => {
                  // 立刻落盘当前第①步草稿与步骤号，避免 300ms 防抖未触发就被步骤切换取消
                  void patchWizardDraft({
                    step: 2,
                    llm: {
                      baseUrl: s.llmBaseUrl,
                      apiKey: s.llmApiKey,
                      model: s.llmModel,
                      protocol: s.llmProtocol ?? 'chat-completions',
                      planSel,
                      planSource,
                      urlSource,
                    },
                  });
                  setWizardStep(2);
                }}
              >
                暂时跳过，稍后配置
              </button>
            </div>
          </section>
        )}

        {wizardStep === 2 && (
          <section class="wiz-card">
            <h2>2 · 连接 Obsidian · Local REST API</h2>
            <p class="wiz-desc">笔记写入 Obsidian 需要本机 Local REST API 插件；点击「下一步」将自动测试连接，也可先跳过仅使用 AI 问答。</p>
            <RestFields s={s} patchField={patchField} errors={fieldErrors} test={test} onTestConnection={onTestConnection} setTest={setTest} />
            <div class="wiz-actions">
              <button
                class="primary"
                data-testid="btn-wizard-next"
                disabled={wizardBusy !== null}
                onClick={() => void wizardNextStep2()}
              >
                {wizardBusy === 'rest' ? '正在测试连接…' : '下一步 →'}
              </button>
              <button
                class="secondary"
                data-testid="btn-wizard-skip-rest"
                disabled={wizardBusy !== null}
                onClick={() => {
                  // 立刻落盘当前第②步草稿与步骤号（第③步自动暂存 effect 不写）
                  void patchWizardDraft({ step: 3, rest: { port: s.restPort, apiKey: s.restApiKey } });
                  setWizardStep(3);
                }}
              >
                跳过，仅使用 AI 问答
              </button>
            </div>
          </section>
        )}

        {wizardStep === 3 && (
          <section class="wiz-card">
            <h2>3 · 完成</h2>
            {!activeProfileId && (
              <p class="wiz-desc" data-testid="wizard-skip-note" style={{ color: 'var(--ps-text-secondary)' }}>
                本轮跳过了 AI 连接：完成向导后可随时在「设置 → AI 模型」中配置厂家、地址与密钥。
              </p>
            )}
            {!activeProfileId && !formIsPristineNew && (
              <p class="wiz-desc" data-testid="wizard-draft-note" style={{ color: 'var(--ps-text-secondary)' }}>
                你在第 1 步填写的模型信息尚未测试通过，本轮不生成模型配置卡片；完成后会原样保留在「设置 → AI 模型」表单中（未保存），可继续测试并保存。
              </p>
            )}
            <DataScope />
            {wizardError && (
              <p role="alert" data-testid="wizard-error" style={{ fontSize: 'var(--ps-font-caption)', color: 'var(--ps-status-error-strong)', margin: '0 0 12px', lineHeight: 1.7 }}>
                {wizardError}
              </p>
            )}
            <div class="wiz-actions">
              <button class="primary" data-testid="btn-wizard-finish" onClick={finishWizard}>
                开始使用
              </button>
            </div>
          </section>
        )}
      </div>
    );
  }

  // ============================ 常规设置页（A3 分类导航） ============================
  return (
    <div class="opt-page">
      <header class="opt-topbar">
        <div class="opt-brand">
          <Logo size={22} />
          <span>书童 PageSquire</span>
          <span class="opt-version" data-testid="opt-version">{chrome.runtime.getManifest().version}</span>
        </div>
        <span class={`opt-save-state${dirty ? ' dirty' : ''}`} role="status" data-testid="opt-save-state">
          {topSaveText}
        </span>
      </header>
      <div class="settings-layout">
        <aside class="settings-sidebar">
          <div class="sidebar-caption">设置</div>
          <nav aria-label="设置分类">
            {CATEGORIES.map(([id, label]) => (
              <button
                key={id}
                type="button"
                class="settings-nav"
                data-testid={`settings-nav-${id}`}
                aria-current={active === id ? 'page' : 'false'}
                onClick={() => setActive(id)}
              >
                {label}
              </button>
            ))}
          </nav>
          <div class="sidebar-bottom">模型配置可通过浏览器同步；其他设置保存在本机。</div>
        </aside>
        <main class="settings-main">
          <section class="settings-section" aria-label="AI 模型设置" hidden={active !== 'model'}>
            {sectionTitle('AI 模型', '配置回答问题与整理笔记所使用的模型服务。', llmChip)}
            <p>已保存 {profiles.length}/20 份模型配置。{profiles.length > 20 ? ' 同步后超过上限，请删除多余配置。' : ''}</p>
            {profiles.length > 0 && <VisionHint />}
            {/* 需求 10：紧凑卡片列表；默认最多 3 份、使用中置顶，可展开全部/收起。
                本轮：每卡新增「测试」（就地发起连接测试，不影响表单与使用状态） */}
            <div aria-label="已保存的模型配置" data-testid="profile-list">
              {shownProfiles.map(p => {
                const cardTest = cardTests[p.id];
                return (
                  <div
                    class="profile-card"
                    key={p.id}
                    data-testid="profile-card"
                    style={{
                      border: '1px solid var(--ps-border-default)',
                      borderRadius: '10px',
                      padding: '11px 14px',
                      marginBottom: '10px',
                      background: activeProfileId === p.id ? 'var(--ps-surface-inset)' : 'var(--ps-surface-panel)',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '12px', minWidth: 0 }}>
                      <div style={{ minWidth: 0, flex: 1 }}>
                        {/* 名称单行省略 + title 悬停看全名；容器不换行，徽标不被长名挤到下一行 */}
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'nowrap', minWidth: 0 }}>
                          <b style={{ fontWeight: 500, fontSize: 'var(--ps-font-body)', minWidth: 0, flex: '0 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={p.name}>{p.name}</b>
                          {activeProfileId === p.id && <span style={{ ...badgeStyle, flex: 'none' }} data-testid="profile-active">使用中</span>}
                        </div>
                        <div style={{ fontSize: 'var(--ps-font-caption)', color: 'var(--ps-text-secondary)', marginTop: '3px', overflowWrap: 'anywhere' }}>
                          {p.provider || '自定义'} · {p.model || '未填模型名'}
                        </div>
                      </div>
                      <div style={{ display: 'flex', gap: '2px', alignItems: 'center', flexWrap: 'wrap', flex: 'none', justifyContent: 'flex-end' }}>
                        {activeProfileId !== p.id && cardAction('切换', 'profile-switch', () => withDirtyGuard(() => void activateProfile(p), `切换到「${p.name}」`))}
                        {cardTest?.phase === 'testing'
                          ? <button type="button" class="small-action" data-testid="profile-test" disabled>测试中…</button>
                          : cardAction('测试', 'profile-test', () => void testProfileCard(p))}
                        {cardAction('编辑', 'profile-edit', () => withDirtyGuard(() => editProfile(p), `编辑「${p.name}」`))}
                        {/* r7：删除确认移入确认弹层（DESIGN.md 第 6 节）——卡片内只留「删除」入口，
                            确认交互在弹层完成（inline 确认组在 390 窄窗会把卡片挤坏，见 6.1） */}
                        {cardAction('删除', 'profile-delete', () => {
                          setDeleteError('');
                          setReplacementId(profiles.find(item => item.id !== p.id)?.id ?? '');
                          setDeletingProfileId(p.id);
                        })}
                      </div>
                    </div>
                    <VisionStatus settings={settingsFromProfile(DEFAULT_SETTINGS, p)} />
                    {/* 本轮：卡片测试结果就地显示（文字为主颜色为辅；保存/修改后清除旧结果） */}
                    {cardTest && cardTest.phase !== 'testing' && (
                      <div style={{ marginTop: '8px' }} data-testid="profile-card-test-result">
                        <TestBanner ok={cardTest.phase === 'ok'} message={cardTest.message} testid="profile-card-test-banner" />
                      </div>
                    )}
                  </div>
                );
              })}
              {profiles.length === 0 && <p class="hint" data-testid="profile-empty">还没有已保存的模型配置，可在下方填写并保存第一份。</p>}
            </div>
            {profiles.length > 3 && (
              <button type="button" class="text-button" data-testid="btn-profile-toggle" style={{ marginTop: '2px' }} onClick={() => setShowAllProfiles((v) => !v)}>
                {showAllProfiles ? '收起' : `展开全部（共 ${profiles.length} 份）`}
              </button>
            )}
            <div style={{ marginTop: '12px' }}>
              <button type="button" class="secondary" onClick={() => withDirtyGuard(startNewProfile, '添加新配置')} disabled={profiles.length >= 20}>添加模型配置</button>
            </div>
            {profiles.length >= 20 ? (
              <p class="hint" role="status" data-testid="model-cap-hint" style={{ color: 'var(--ps-status-warning-text)', fontWeight: 'var(--ps-weight-semibold)' }}>
                已达上限 20 份，请先删除一份。
              </p>
            ) : (
              <p class="hint">最多保存 20 份；可编辑或删除已保存配置。</p>
            )}
            <label><input type="checkbox" checked={syncModels} onChange={e => changeModelSync((e.currentTarget as HTMLInputElement).checked)} /> 通过浏览器同步模型配置（含 API Key）</label>
            <p class="hint">同步由浏览器服务完成，书童不在自己的服务器保存配置。关闭后此设备保留本地副本，其他设备的配置不受影响。</p>
            {modelNotice && <p role="status" data-testid="model-notice">{modelNotice}</p>}
            {/* 0.4.4：新建态（profileId 为空）不渲染「配置名称」——名称由 autoProfileName 自动生成
                （下拉所示套餐 → 套餐标签，否则 → 模型名）；改名走卡片「编辑」，与向导第①步口径一致 */}
            {!!profileId && (
              <FieldGroup id="setting-modelName" label="配置名称"><input id="setting-modelName" class="field" maxLength={30} value={profileName} onInput={e => setProfileName((e.currentTarget as HTMLInputElement).value)} placeholder="例如：工作用 DeepSeek" /></FieldGroup>
            )}
            <LlmFields
              s={s}
              patchField={patchField}
              errors={fieldErrors}
              llmTest={llmTest}
              onTestLlm={onTestLlm}
              planSel={planSel}
              detectedProvider={detectedProvider}
              urlSource={urlSource}
              keyNotice={keyNotice}
              candidates={modelOptions}
              protocolOptions={protocolOptions}
              onPickPlan={onPickPlan}
              onUrlInput={onUrlInput}
              onProtocolChange={onProtocolChange}
              onUsePresetUrl={usePresetUrl}
            />
            <ModelLimitFields settings={s} errors={fieldErrors} onField={updateModelLimitField} />
            <details class="info-section">
              <summary>数据发送范围</summary>
              <DataScope />
            </details>
            <p class="section-note">配置 AI 后即可使用问答。需要保存笔记时，再连接 Obsidian。</p>
          </section>

          <section class="settings-section" aria-label="Obsidian 设置" hidden={active !== 'obsidian'}>
            {sectionTitle('Obsidian', '通过本机 Local REST API 连接知识库。', restChip)}
            <RestFields s={s} patchField={patchField} errors={fieldErrors} test={test} onTestConnection={onTestConnection} setTest={setTest} />
            <FieldGroup id="setting-obsidianVaultName" label="Vault 名称" hint="选填。填写后可直达笔记；留空时「打开笔记」会复制路径。">
              <input
                class="field"
                type="text"
                id="setting-obsidianVaultName"
                data-testid="obsidian-vault-name"
                value={s.obsidianVaultName ?? ''}
                placeholder="例如：Personal_knowledge_base（Obsidian 左下角显示的库名）"
                onInput={(e) => patchField('obsidianVaultName', (e.target as HTMLInputElement).value)}
              />
            </FieldGroup>
            <p class="section-note">
              填写后任务台/浮窗的「打开笔记」会用 obsidian:// 协议直接在 Obsidian 中打开对应笔记；留空则点击时复制笔记路径（需手动到
              Obsidian 定位）。仅对本机已安装 Obsidian 有效。
            </p>
          </section>

          <section class="settings-section" aria-label="笔记与归档设置" hidden={active !== 'notes'}>
            {sectionTitle('笔记与归档', '确定笔记写到哪里，以及转写与归档方式。')}
            <FieldGroup id="setting-noteDir" label="笔记目标目录" hint="知识库内的相对路径，例如 11_Generate/。">
              <input
                class="field"
                type="text"
                id="setting-noteDir"
                data-testid="note-dir"
                value={s.noteDir}
                placeholder={DEFAULT_SETTINGS.noteDir}
                onInput={(e) => patchField('noteDir', (e.target as HTMLInputElement).value)}
              />
            </FieldGroup>
            <div class="toggle-list">
              <ToggleRow
                id="setting-archiveRawSubtitle"
                label="转笔记时同步归档原始字幕"
                desc="视频转笔记时，将原始字幕作为附属文件保存在 .ps-raw/ 目录。"
                testid="archive-raw"
                checked={s.archiveRawSubtitle}
                onChange={(v) => patchField('archiveRawSubtitle', v)}
              />
            </div>
            <details class="info-section">
              <summary>自定义转写提示词</summary>
              <p>留空使用内置规则。需要调整字幕转书面笔记的风格时，在这里填写完整提示词。</p>
              <textarea
                class="field prompt-area"
                id="setting-transcribePromptOverride"
                data-testid="transcribe-prompt"
                value={s.transcribePromptOverride}
                placeholder="留空即可。如需自定义“字幕→书面笔记”的转写风格，在此填写完整提示词。"
                onInput={(e) => patchField('transcribePromptOverride', (e.target as HTMLTextAreaElement).value)}
              />
            </details>
          </section>

          <section class="settings-section" aria-label="对话与通知设置" hidden={active !== 'conversation'}>
            {sectionTitle('对话与通知', '按你的浏览习惯，决定会话与提示怎样出现。')}
            <div class="toggle-list">
              <ToggleRow
                id="setting-sessionPerTab"
                label="换页面后使用新会话"
                desc="开启后，换页面（含站内跳转、不刷新页面的站内路由）自动开新会话；同一页面刷新继续原会话，返回看过的页面恢复该页会话；跨页续聊用空白页「继续最近会话」。关闭则所有页面共用当前会话。"
                testid="session-per-tab"
                checked={s.sessionPerTab}
                onChange={(v) => patchField('sessionPerTab', v)}
              />
              <ToggleRow
                id="setting-pageQuoteButton"
                label="网页划选追问"
                desc="选中网页文字时显示书童图标，点击后在选区附近打开快捷提问小窗。关闭后图标不显示，仍可用「快捷提问」快捷键。"
                testid="page-quote-button"
                checked={s.pageQuoteButton !== false}
                onChange={(v) => patchField('pageQuoteButton', v)}
              />
              <ToggleRow
                id="setting-autoExpand"
                label="切换页面后自动展开"
                desc="默认关闭。关闭时由你主动唤出，减少对浏览的打扰。"
                testid="auto-expand"
                checked={s.autoExpand}
                onChange={(v) => patchField('autoExpand', v)}
              />
              <ToggleRow
                id="setting-taskNotifications"
                label="任务系统通知"
                desc="提醒笔记就绪、写入完成或失败；默认关闭，状态由悬浮球角标显示。"
                testid="task-notifications"
                checked={s.taskNotifications}
                onChange={(v) => patchField('taskNotifications', v)}
              />
            </div>
            <div class="spaced-field">
              <FieldGroup id="setting-sessionRetentionDays" label="会话自动清理天数" hint="1–365 天。" error={fieldErrors.sessionRetentionDays}>
                <input
                  class="field"
                  type="number"
                  id="setting-sessionRetentionDays"
                  data-testid="retention-days"
                  min={1}
                  max={365}
                  aria-invalid={fieldErrors.sessionRetentionDays ? 'true' : undefined}
                  value={s.sessionRetentionDays}
                  onInput={(e) => patchField('sessionRetentionDays', Number((e.target as HTMLInputElement).value))}
                />
              </FieldGroup>
            </div>
            {active === 'conversation' && <VisualCache />}
          </section>

          <section class="settings-section" aria-label="快捷键设置" hidden={active !== 'shortcuts'}>
            {sectionTitle('快捷键', '浮窗内操作与浏览器级唤出分别管理。')}
            <ShortcutsCard s={s} patch={patch} />
          </section>
        </main>
      </div>

      {/* A3 保存条：固定可达（保存 / dirty 标记 / 保存结果）。
          「撤销未保存修改」按钮已移除（需求 6）：未保存状态保留，切换/编辑/删除/新增前经丢弃确认层 */}
      <footer class="settings-savebar">
        {dirty && (
          <span class="dirty" data-testid="dirty-mark">
            ● 有未保存的修改
          </span>
        )}
        <div class={`status ${save.phase === 'ok' ? 'ok' : save.phase === 'fail' ? 'err' : ''}`}>
          {save.phase === 'ok' && save.message}
          {save.phase === 'fail' && save.message}
        </div>
        <div class="savebar-actions">
          <button class="primary" data-testid="btn-save" onClick={() => void persistSettings()} disabled={save.phase === 'saving'}>
            {save.phase === 'saving' ? '保存中…' : '保存设置'}
          </button>
        </div>
      </footer>
      {/* r7：删除确认层（DESIGN.md 第 6 节确认层规范，结构与「丢弃未保存修改」确认层一致）。
          三要素齐全：配置名 + 同步影响（syncModels 开/关）+ 使用中影响；打开聚焦「取消」，
          Esc 关闭，取消不删；「删除」保留 withDirtyGuard 包装（dirty 时先弹丢弃确认层——
          本层 JSX 在丢弃层之前，同为 z-index:100 时丢弃层 DOM 靠后、视觉在上，叠放可用）。
          testid 沿用旧 inline 确认组的 profile-delete-cancel / profile-delete-confirm 供 QA 定位 */}
      {deletingProfile && (
        <div
          class="confirm-overlay fixed"
          data-testid="delete-confirm"
          onKeyDown={(e) => {
            if (e.key === 'Escape' && !deleteBusy) setDeletingProfileId('');
          }}
        >
          <div class="confirm-box" role="alertdialog" aria-modal="true" aria-labelledby="delete-confirm-title">
            <h2 id="delete-confirm-title">删除这份模型配置？</h2>
            <p data-testid="delete-confirm-desc">
              将删除「{deletingProfile.name}」（{deletingProfile.model || '未填模型名'}）。{syncModels ? '删除会同步到其他设备。' : '仅删除本机配置。'}
              {activeProfileId === deletingProfile.id && (alternatives.length ? '该配置正在使用，删除后将切换到下方选定的模型。' : '删除后需要配置模型才能继续提问。')}
            </p>
            {alternatives.length > 0 && (
              <label class="form-label">删除后使用
                <select class="field" data-testid="profile-replacement" value={replacementId}
                  onChange={e => setReplacementId(e.currentTarget.value)} disabled={deleteBusy}>
                  {alternatives.map(p => <option key={p.id} value={p.id}>{p.name} · {p.model}</option>)}
                </select>
              </label>
            )}
            {deleteError && <p role="alert" style={{color:'var(--ps-status-error-text)'}}>{deleteError}</p>}
            <div>
              <button class="secondary" autoFocus disabled={deleteBusy} data-testid="profile-delete-cancel" onClick={() => setDeletingProfileId('')}>
                取消
              </button>
              <button
                type="button"
                class="btn-danger"
                data-testid="profile-delete-confirm"
                disabled={deleteBusy || (alternatives.length > 0 && !alternatives.some(p => p.id === replacementId))}
                onClick={() => withDirtyGuard(() => void removeProfile(deletingProfile), `删除「${deletingProfile.name}」（${deletingProfile.model || '未填模型名'}）`)}
              >
                删除
              </button>
            </div>
          </div>
        </div>
      )}
      {/* 需求 6：丢弃未保存修改确认层（标题、影响说明、取消与确认；打开时先聚焦取消） */}
      {discardConfirm && (
        <div
          class="confirm-overlay fixed"
          data-testid="discard-confirm"
          onKeyDown={(e) => {
            if (e.key === 'Escape') setDiscardConfirm(null);
          }}
        >
          <div class="confirm-box" role="alertdialog" aria-modal="true" aria-labelledby="discard-confirm-title">
            <h2 id="discard-confirm-title">丢弃未保存的修改？</h2>
            <p>{discardConfirm.desc}</p>
            <div>
              <button class="secondary" autoFocus data-testid="btn-discard-cancel" onClick={() => setDiscardConfirm(null)}>
                取消
              </button>
              <button
                class="primary"
                data-testid="btn-discard-confirm"
                onClick={() => {
                  const run = discardConfirm.run;
                  setDiscardConfirm(null);
                  run();
                }}
              >
                丢弃并继续
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** 开关行（A3 .toggle-row；共享样式） */
function ToggleRow({
  id,
  label,
  desc,
  testid,
  checked,
  onChange,
}: {
  id: string;
  label: string;
  desc: string;
  testid: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <div class="toggle-row">
      <div>
        <label for={id}>{label}</label>
        <p>{desc}</p>
      </div>
      <input
        class="toggle"
        id={id}
        type="checkbox"
        role="switch"
        data-testid={testid}
        checked={checked}
        onChange={(e) => onChange((e.target as HTMLInputElement).checked)}
      />
    </div>
  );
}

/** 浮窗内快捷键：动作 id → 生效键位（经 resolvePanelShortcuts 规范化）。
 *  未配置用默认；'' = 已禁用；默认不绑定的动作同样返回 null */
function effectiveCombo(s: Settings, id: PanelShortcutAction): string | null {
  return resolvePanelShortcuts(s.panelShortcuts)[id];
}

/** 快捷键分类：浮窗内键位录制（校验 + 冲突检测）、恢复/禁用与浏览器级命令展示。
 *  导出供界面级单测（qa/harness/shortcut-settings-ui-unit.mjs）直接渲染真实组件。 */
export function ShortcutsCard({ s, patch }: { s: Settings; patch: (p: Partial<Settings>) => void }) {
  const [recording, setRecording] = useState<PanelShortcutAction | null>(null);
  const [err, setErr] = useState<{ id: PanelShortcutAction; msg: string } | null>(null);
  const [browserCommands, setBrowserCommands] = useState<chrome.commands.Command[]>([]);
  const [showAddress, setShowAddress] = useState(false);
  const [copied, setCopied] = useState('');
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    // 展示浏览器级命令的实际绑定（用户可能在浏览器快捷键页改过）。
    // 页面重新可见 / 窗口重新获得焦点时重读一次，从浏览器快捷键页返回即见最新绑定；
    // 不做高频轮询、不新增权限。
    const refresh = () => {
      void chrome.commands
        .getAll()
        .then((cmds) => setBrowserCommands(cmds.filter((c) => !!c.name)))
        .catch(() => setBrowserCommands([]));
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    refresh();
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', refresh);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', refresh);
    };
  }, []);

  // 录制：Esc 取消（Esc 本身用「恢复」默认即可绑回），其余组合校验后写入待保存设置
  useEffect(() => {
    if (!recording) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      // 输入法组合中的按键（Windows 常见 keyCode 229 兼容态 / Process 键名）：不录入、
      // 保持录制态（浮窗运行时监听同有此保护）
      if (e.isComposing || e.keyCode === 229 || e.key === 'Process') return;
      if (e.key === 'Escape') {
        setRecording(null);
        return;
      }
      const combo = formatKeyCombo(e);
      if (!combo) return; // 纯修饰键：继续等待主键
      // 校验与冲突判定都经规范化比较（大小写、修饰键顺序差异视为同一个键）
      let msg = validateCombo(combo);
      if (!msg) {
        msg = panelConflict(
          combo,
          PANEL_SHORTCUT_META.filter((m) => m.id !== recording).map((m) => ({
            id: m.id,
            label: m.label,
            combo: effectiveCombo(s, m.id),
          })),
        );
      }
      if (!msg) msg = browserCommandConflict(combo, browserCommands);
      if (msg) {
        setErr({ id: recording, msg });
        return; // 保持录制态，可继续尝试其他组合
      }
      setErr(null);
      patch({ panelShortcuts: { ...s.panelShortcuts, [recording]: combo } });
      setRecording(null);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [recording, s, browserCommands]);

  function openBrowserShortcuts(): void {
    // Edge/Chrome 的扩展快捷键管理页；个别版本不允许扩展打开 WebUI 页，提示文案兜底
    const url = navigator.userAgent.includes('Edg/')
      ? 'edge://extensions/shortcuts'
      : 'chrome://extensions/shortcuts';
    void chrome.tabs.create({ url }).catch(() => undefined);
  }

  async function copyAddress(addr: string) {
    try {
      await navigator.clipboard.writeText(addr);
      setCopied(addr);
      if (copyTimer.current) clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied(''), 2000);
    } catch {
      /* 剪贴板被拒：地址已可见，手动复制 */
    }
  }

  // 常驻冲突提示（每次渲染都按生效键位计算，不只在录制那一刻）：浮窗内两启用动作同键、
  // 与浏览器级命令实际绑定同键、已保存但现在不允许的键位——覆盖旧配置本来就冲突、
  // 保存后重新打开等来源。已有冲突持续提醒，新引入的冲突还会在保存前拦截。
  const resolved = resolvePanelShortcuts(s.panelShortcuts);
  const conflictOther = new Map(findPanelConflicts(resolved).map((c) => [c.id, c.other]));

  return (
    <>
      <p class="shortcuts-info">
        浮窗快捷键只在浮窗内生效（不劫持页面与 B 站播放器按键）；「快捷提问」例外——在网页有焦点且有选中文字时生效。点击键位后录入组合键，按 Esc 取消录入；修改后点击底部「保存设置」。
      </p>
      <div class="hk-list" data-testid="shortcut-list">
        {PANEL_SHORTCUT_META.map((meta) => {
          const cur = effectiveCombo(s, meta.id);
          const rec = recording === meta.id;
          const risk = cur ? comboRiskHint(cur) : null; // 生效键位命中已知冲突来源时的就近提醒（不拦截）
          const conflictWith = conflictOther.get(meta.id);
          const browserHit = cur ? browserCommandConflict(cur, browserCommands) : null;
          // 旧版本保存、但现在不能通过录制校验的键位（输入／编辑键、文本编辑基础键、
          // 保留键等）：就近提示更换或禁用，不自动清除（运行时放行编辑和导航键）；
          // 分类复用同一套校验规则（savedComboWarning）：保留键／系统键页面收不到走通用
          // 文案，输入／编辑键说影响输入，其余说已不允许绑定
          const legacyWarn = cur ? savedComboWarning(cur) : null;
          return (
            <div class="shortcut-row" key={meta.id} data-testid={`hk-row-${meta.id}`}>
              <div class="shortcut-info">
                <b>{meta.label}</b>
                <p>{meta.desc}</p>
                {risk && (
                  <span class="shortcut-hint" data-testid="hk-risk">
                    {risk}
                  </span>
                )}
                {conflictWith && (
                  <span class="shortcut-error" data-testid="hk-conflict">
                    与「{PANEL_SHORTCUT_META.find((m) => m.id === conflictWith)?.label}」冲突（同键只有一个动作会生效）
                  </span>
                )}
                {browserHit && (
                  <span class="shortcut-error" data-testid="hk-browser-conflict">
                    {browserHit}
                  </span>
                )}
                {legacyWarn && (
                  <span class="shortcut-error" data-testid="hk-edit-warn">
                    {legacyWarn}
                  </span>
                )}
                {err?.id === meta.id && (
                  <span class="shortcut-error" role="alert" data-testid="hk-err">
                    {err.msg}
                  </span>
                )}
              </div>
              <button
                type="button"
                class={`key-button${rec ? ' recording' : ''}${cur ? '' : ' off'}`}
                id={`hk-key-${meta.id}`}
                data-testid={`hk-key-${meta.id}`}
                title="点击后按下新组合键（Esc 取消；Blur 也会取消）"
                onClick={() => {
                  setErr(null);
                  setRecording(rec ? null : meta.id);
                }}
                onBlur={() => {
                  if (rec) setRecording(null);
                }}
              >
                {rec ? '按下新组合键…' : (cur ?? '已禁用')}
              </button>
              <button
                type="button"
                class="small-action"
                title="恢复默认键位"
                aria-label={`恢复${meta.label}默认快捷键`}
                onClick={() => {
                  setErr(null);
                  // 「恢复」直接改配置、绕过录制校验：恢复后的默认键与其他启用中动作的
                  // 生效键位相同时不应用，就地提示怎么办；无冲突时行为不变
                  const def = DEFAULT_PANEL_SHORTCUTS[meta.id];
                  const conflict = def
                    ? browserCommandConflict(def, browserCommands) ?? restoreConflictReason(
                        def,
                        PANEL_SHORTCUT_META.filter((m) => m.id !== meta.id).map((m) => ({
                          id: m.id,
                          label: m.label,
                          combo: effectiveCombo(s, m.id),
                        })),
                      )
                    : null;
                  if (conflict) {
                    setErr({ id: meta.id, msg: conflict });
                    return;
                  }
                  const next = { ...s.panelShortcuts };
                  delete next[meta.id];
                  patch({ panelShortcuts: next });
                }}
              >
                恢复
              </button>
              <button
                type="button"
                class="small-action"
                title="禁用该动作的快捷键"
                aria-label={`禁用${meta.label}快捷键`}
                onClick={() => {
                  setErr(null);
                  patch({ panelShortcuts: { ...s.panelShortcuts, [meta.id]: '' } });
                }}
              >
                禁用
              </button>
            </div>
          );
        })}
      </div>
      <div class="shortcut-tools">
        <button
          type="button"
          class="secondary"
          onClick={() => {
            const conflict = changedShortcutConflict(resolved, resolvePanelShortcuts(), browserCommands);
            if (conflict) {
              setErr(conflict);
              document.getElementById(`hk-key-${conflict.id}`)?.focus();
              return;
            }
            setErr(null);
            patch({ panelShortcuts: {} });
          }}
        >
          全部恢复默认
        </button>
        <span>恢复默认可重新启用 Esc（录制时 Esc 用于取消）。</span>
      </div>
      <div class="browser-shortcuts">
        <h2>浏览器级快捷键</h2>
        <p class="shortcuts-info">
          由浏览器统一管理。「未设置」表示当前没有绑定快捷键。从旧版本升级后，浏览器可能保留原有绑定。这里显示实际绑定，可在浏览器快捷键页修改或清除。
        </p>
        {(() => {
          // 绑定信息以浏览器返回为准（可能为空：冲突、主动取消等原因都有可能，不预设）
          const toggleCmd = browserCommands.find((c) => c.name === 'toggle-squire');
          const toggleUnbound = browserCommands.length > 0 && !toggleCmd?.shortcut;
          return (
            <div class="browser-command" data-testid="browser-commands">
              {browserCommands.map((c) => {
                const risk = c.shortcut ? comboRiskHint(c.shortcut) : null;
                return (
                  <div key={c.name}>
                    <div class="browser-command-row">
                      <span>{c.description ?? c.name}</span>
                      <kbd>{c.shortcut || '未设置'}</kbd>
                    </div>
                    {risk && (
                      <p class="shortcut-hint" data-testid="browser-risk">
                        {risk}
                      </p>
                    )}
                    {c.name === 'region-annotation' && !c.shortcut && (
                      <p class="shortcut-hint">区域标注尚未绑定，可在浏览器快捷键页设置为 Alt+Shift+V 或其他可用组合。</p>
                    )}
                    {c.name === 'toggle-squire' && toggleUnbound && (
                      <p class="shortcut-hint" data-testid="toggle-unbound-hint">
                        「呼出/收起书童浮窗」当前没有绑定按键，可点击下方按钮到浏览器快捷键页设置。
                      </p>
                    )}
                  </div>
                );
              })}
              {browserCommands.length === 0 && <p>读取命令列表失败，请到浏览器快捷键页查看</p>}
            </div>
          );
        })()}
        <button type="button" class="secondary" data-testid="btn-open-browser-shortcuts" onClick={openBrowserShortcuts}>
          浏览器快捷键设置入口
        </button>
        <div class="browser-help" hidden={!showAddress}>
          <p>在浏览器地址栏打开对应地址，可修改这些快捷键。</p>
          <div>
            <code>edge://extensions/shortcuts</code>
            <button
              type="button"
              class="small-action"
              data-testid="btn-copy-edge-shortcuts"
              onClick={() => void copyAddress('edge://extensions/shortcuts')}
            >
              <Icon name="copy" size={13} /> {copied === 'edge://extensions/shortcuts' ? '已复制' : '复制'}
            </button>
          </div>
          <div>
            <code>chrome://extensions/shortcuts</code>
            <button
              type="button"
              class="small-action"
              data-testid="btn-copy-chrome-shortcuts"
              onClick={() => void copyAddress('chrome://extensions/shortcuts')}
            >
              <Icon name="copy" size={13} /> {copied === 'chrome://extensions/shortcuts' ? '已复制' : '复制'}
            </button>
          </div>
        </div>
        <button type="button" class="text-button toggle-address" onClick={() => setShowAddress((v) => !v)}>
          {showAddress ? '收起地址' : '未自动打开？查看地址'}
        </button>
      </div>
    </>
  );
}

/** LLM 字段组（向导①与「AI 模型」分类共用，testid 复用）。
 *  联动（需求 1/2/7/8/9）：厂家／套餐 → 协议 → 预设 URL → 模型候选 → Key；
 *  手填 URL 反向识别；预设/手填来源区分（urlSource）；选择状态显示在下拉当前值上。 */
function LlmFields({
  s,
  patchField,
  errors,
  llmTest,
  onTestLlm,
  planSel,
  detectedProvider,
  urlSource,
  keyNotice,
  candidates,
  protocolOptions,
  onPickPlan,
  onUrlInput,
  onProtocolChange,
  onUsePresetUrl,
}: {
  s: Settings;
  patchField: <K extends keyof Settings>(key: K, value: Settings[K]) => void;
  errors: Partial<Record<ErrorField, string>>;
  llmTest: { phase: 'idle' | 'testing' } | { phase: 'ok' | 'fail'; message: string };
  onTestLlm: () => void;
  planSel: PlanSel | null;
  detectedProvider: string | null;
  urlSource: UrlSource;
  keyNotice: string;
  candidates: string[];
  protocolOptions: LlmProtocol[];
  onPickPlan: (key: string) => void;
  onUrlInput: (value: string) => void;
  onProtocolChange: (proto: LlmProtocol) => void;
  onUsePresetUrl: () => void;
}) {
  const [showKey, setShowKey] = useState(false);
  const planValue = planSel ? planKey(planSel) : detectedProvider ? `${detectedProvider}|` : '';
  return (
    <>
      <FieldGroup id="model-preset" label="厂家／套餐" hint="选择后自动填入协议与地址；先手动填地址可自动识别厂家。同一服务的不同协议在「接口协议」下拉中切换。">
        <select id="model-preset" class="field" value={planValue} data-testid="model-preset" onChange={e => onPickPlan((e.currentTarget as HTMLSelectElement).value)}>
          <option value="">自定义（手动填写）</option>
          {detectedProvider && !planSel && (
            <option value={`${detectedProvider}|`}>{detectedProvider}（已识别，请选择套餐）</option>
          )}
          {PLAN_GROUPS.map(([provider, labels]) => (
            <optgroup key={provider} label={provider}>
              {labels.map(label => (
                <option key={`${provider}|${label}`} value={`${provider}|${label}`}>{label}</option>
              ))}
            </optgroup>
          ))}
        </select>
      </FieldGroup>
      <FieldGroup id="model-protocol" label="接口协议" hint="仅显示该厂家／套餐实际支持且书童已接入的协议。">
        <select
          id="model-protocol"
          class="field"
          value={s.llmProtocol ?? 'chat-completions'}
          data-testid="model-protocol"
          onChange={e => onProtocolChange((e.currentTarget as HTMLSelectElement).value as LlmProtocol)}
        >
          {protocolOptions.map(proto => (
            <option key={proto} value={proto}>{PROTOCOL_LABELS[proto]}</option>
          ))}
        </select>
      </FieldGroup>
      <FieldGroup id="setting-llmBaseUrl" label="Base URL" hint="模型服务的接口地址。" error={errors.llmBaseUrl}>
        <input
          class="field"
          type="text"
          id="setting-llmBaseUrl"
          data-testid="llm-base-url"
          aria-invalid={errors.llmBaseUrl ? 'true' : undefined}
          value={s.llmBaseUrl}
          placeholder="选择厂家／套餐后自动填入，或手动输入接口地址"
          onInput={(e) => onUrlInput((e.target as HTMLInputElement).value)}
        />
        {planSel && urlSource === 'manual' && !!s.llmBaseUrl.trim() && (
          <div style={{ marginTop: '6px', display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <span style={{ fontSize: 'var(--ps-font-caption)', color: 'var(--ps-text-secondary)' }}>当前地址为手动填写</span>
            <button type="button" class="text-button" data-testid="btn-use-preset-url" onClick={onUsePresetUrl}>
              使用预设地址
            </button>
          </div>
        )}
      </FieldGroup>
      <div class="fields-row">
        <FieldGroup id="setting-llmApiKey" label="模型 API Key" hint="调用时发送给配置的模型服务；开启同步时由浏览器同步到其他设备。" error={errors.llmApiKey}>
          <div class="input-with-action">
            <input
              class="field"
              type={showKey ? 'text' : 'password'}
              id="setting-llmApiKey"
              data-testid="llm-api-key"
              aria-invalid={errors.llmApiKey ? 'true' : undefined}
              value={s.llmApiKey}
              placeholder="在此填入你的 API Key"
              autocomplete="off"
              onInput={(e) => patchField('llmApiKey', (e.target as HTMLInputElement).value)}
            />
            <button
              type="button"
              class="reveal"
              data-testid="btn-reveal-llm-key"
              aria-label={showKey ? '隐藏模型 API Key' : '显示模型 API Key'}
              onClick={() => setShowKey((v) => !v)}
            >
              {showKey ? '隐藏' : '显示'}
            </button>
          </div>
          {keyNotice && !s.llmApiKey.trim() && (
            <div role="status" data-testid="key-notice" style={{ fontSize: 'var(--ps-font-caption)', color: 'var(--ps-status-warning-strong)', marginTop: '6px', lineHeight: 1.7 }}>
              {keyNotice}
            </div>
          )}
        </FieldGroup>
        <FieldGroup id="setting-llmModel" label="模型名" hint="思考型模型亦可，浮窗仅展示正式回答（不展示思考过程）。" error={errors.llmModel}>
          {/* 本轮：原生 datalist 换自绘 combobox——datalist 有值时只展开前缀过滤后的候选且无法关闭，
              m3.1-flash 场景看不到 m3；自绘列表完整保留全部候选（去重逻辑不变），命中项排前不做高亮着色。
              候选为空（地址未命中预设）时不显示触发按钮，直接自由输入。 */}
          <ModelNameCombobox
            id="setting-llmModel"
            value={s.llmModel}
            onValue={(v) => patchField('llmModel', v)}
            candidates={candidates}
            invalid={!!errors.llmModel}
            placeholder="从候选中选择，或直接输入模型名"
            inputTestid="llm-model"
            triggerTestid="llm-model-trigger"
            popTestid="llm-model-pop"
          />
        </FieldGroup>
      </div>
      <VisionHint />
      <div class="test-line">
        <button class="secondary" data-testid="btn-llm-test" onClick={onTestLlm} disabled={llmTest.phase === 'testing'}>
          {llmTest.phase === 'testing' ? '测试中…' : '测试模型连接'}
        </button>
        <VisionStatus settings={s} />
        {llmTest.phase === 'ok' && <TestBanner ok message={/连接成功/.test(llmTest.message) ? llmTest.message : `连接成功 · ${llmTest.message}`} testid="llm-test-result" />}
        {llmTest.phase === 'fail' && <TestBanner ok={false} message={llmTest.message} testid="llm-test-result" />}
      </div>
    </>
  );
}

/** 模型限值覆盖（A3）：.info-section 折叠，三项走共享 FieldGroup（标签关联、就地错误、
 *  aria-invalid 错误边界）。占位显示目录已核实值或「自动」，不伪装已填值；
 *  逐字段回调（onField）只清除当前字段的错误，保存时统一校验并展开定位。 */
function ModelLimitFields({ settings, errors, onField }: {
  settings: Settings;
  errors: Partial<Record<ErrorField, string>>;
  onField: (key: LimitField, value: number | undefined) => void;
}) {
  const limits = settings.llmLimits;
  const catalog = catalogModelLimits(settings.llmBaseUrl, settings.llmProtocol ?? 'chat-completions', settings.llmModel);
  return (
    <details class="info-section" id="model-limit-settings">
      <summary>{limits ? '模型上下文限制（已自定义）' : '模型上下文限制'}</summary>
      <p>单位为 Token。留空使用已收录的规格，或由书童保守估算。填写的上限只适用于当前接口地址、协议和模型。</p>
      {/* 目录（生成数据 + 手写表）查不到该模型的窗口且用户未填总窗口时，提示估算口径；不强制填写。 */}
      {!catalog?.contextWindow && !limits?.contextWindow && (
        <p data-testid="window-estimate-hint">
          未在目录中找到该模型的窗口数据：留空时书童将按 128K 估算上下文；填写「上下文总窗口」后能更充分地利用该模型的窗口。
        </p>
      )}
      {LIMIT_FIELDS.map(([key, label]) => {
        const id = `setting-${key}`;
        return (
          <FieldGroup key={key} id={id} label={label} error={errors[key]}>
            <input
              id={id}
              class="field"
              type="number"
              inputMode="numeric"
              min={1}
              step={1}
              aria-invalid={errors[key] ? 'true' : undefined}
              value={limits?.[key] ?? ''}
              placeholder={catalog?.[key]?.toString() ?? '自动'}
              onInput={(e) => {
                const raw = e.currentTarget.value;
                // type="number" 对非法输入与清空都返回空串：按留空处理（可解析但非法的
                // 值如实上交，由保存校验拦截）；逐项更新不覆盖其他限值字段。
                if (!raw) onField(key, undefined);
                else onField(key, Number(raw));
              }}
            />
          </FieldGroup>
        );
      })}
    </details>
  );
}

/** REST 两项 + 测试按钮 + 连接准备引导与自动恢复检测（向导②与「Obsidian」分类共用，testid 复用） */
function RestFields({
  s,
  patchField,
  errors,
  test,
  onTestConnection,
  setTest,
}: {
  s: Settings;
  patchField: <K extends keyof Settings>(key: K, value: Settings[K]) => void;
  errors: Partial<Record<ErrorField, string>>;
  test: TestState;
  onTestConnection: () => void;
  setTest: (t: TestState) => void;
}) {
  const [showKey, setShowKey] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);

  // Local REST 不可达时持续轮询，装好后自动转为可用；同时展开连接准备引导
  useEffect(() => {
    if (test.phase === 'fail' && test.kind === 'unreachable') setGuideOpen(true);
  }, [test]);
  useEffect(() => {
    if (test.phase !== 'fail' || test.kind !== 'unreachable') return;
    const timer = setInterval(async () => {
      const r = await probeRest(restConnFromSettings(s));
      if (r.ok) setTest({ phase: 'ok', message: 'Local REST API 已恢复连接' });
    }, REST_POLL_INTERVAL);
    return () => clearInterval(timer);
  }, [test, s]);

  return (
    <>
      <div class="fields-row port-key">
        <FieldGroup id="setting-restPort" label="端口" hint="默认 27123。" error={errors.restPort}>
          <input
            class="field"
            type="number"
            id="setting-restPort"
            data-testid="rest-port"
            aria-invalid={errors.restPort ? 'true' : undefined}
            value={s.restPort}
            onInput={(e) => patchField('restPort', Number((e.target as HTMLInputElement).value) || 27123)}
          />
        </FieldGroup>
        <FieldGroup id="setting-restApiKey" label="Local REST API Key" hint="填写插件设置中的密钥。">
          <div class="input-with-action">
            <input
              class="field"
              type={showKey ? 'text' : 'password'}
              id="setting-restApiKey"
              data-testid="rest-api-key"
              value={s.restApiKey}
              placeholder="Local REST API 插件设置中的 API Key"
              autocomplete="off"
              onInput={(e) => patchField('restApiKey', (e.target as HTMLInputElement).value)}
            />
            <button
              type="button"
              class="reveal"
              data-testid="btn-reveal-rest-key"
              aria-label={showKey ? '隐藏 Local REST API Key' : '显示 Local REST API Key'}
              onClick={() => setShowKey((v) => !v)}
            >
              {showKey ? '隐藏' : '显示'}
            </button>
          </div>
        </FieldGroup>
      </div>
      <div class="test-line">
        <button class="secondary" data-testid="btn-test" onClick={onTestConnection} disabled={test.phase === 'testing'}>
          {test.phase === 'testing' ? '测试中…' : '测试知识库连接'}
        </button>
        {test.phase === 'ok' && <TestBanner ok message={test.message} />}
        {test.phase === 'fail' && (
          <div
            role="status"
            style={{
              display: 'inline-flex',
              flexDirection: 'column',
              alignItems: 'flex-start',
              gap: '2px',
              maxWidth: '100%',
              padding: '7px 12px',
              borderRadius: '8px',
              fontSize: 'var(--ps-font-label)',
              fontWeight: 500,
              lineHeight: 1.6,
              background: 'var(--ps-status-error-surface)',
              color: 'var(--ps-status-error-strong)',
              border: '1px solid color-mix(in srgb, var(--ps-status-error-strong) 30%, transparent)',
            }}
          >
            <span style={{ overflowWrap: 'anywhere' }}>{test.message}</span>
            {test.kind === 'unreachable' && <span class="polling" style={{ fontWeight: 400 }}>正在自动检测连接，装好后本页会自动提示恢复…</span>}
          </div>
        )}
      </div>
      <details class="info-section guide" open={guideOpen} onToggle={(e) => setGuideOpen((e.target as HTMLDetailsElement).open)}>
        <summary>连接前需要准备什么？</summary>
        <ol>
          <li>打开 Obsidian → 设置 → 第三方插件，关闭安全模式（如尚未关闭）</li>
          <li>
            在社区插件市场搜索 “Local REST API” 并安装、启用（
            <a href={REST_PLUGIN_MARKET} target="_blank" rel="noreferrer">
              市场页面
            </a>{' '}
            ·{' '}
            <a href={REST_PLUGIN_GITHUB} target="_blank" rel="noreferrer">
              GitHub
            </a>
            ）
          </li>
          <li>
            进入该插件设置，确认端口为 {s.restPort || 27123}，复制 API Key 填到上方输入框
          </li>
          <li>保持 Obsidian 打开（插件随 Obsidian 运行），再测试连接</li>
        </ol>
      </details>
    </>
  );
}
