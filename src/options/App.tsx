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
import { useEffect, useRef, useState } from 'preact/hooks';
import type { ComponentChild } from 'preact';
import type { Settings } from '../shared/types';
import { MODEL_PRESETS, matchPresetByUrl, presetsFor, protocolsForProvider, type ModelPreset } from '../shared/model-presets';
import { getModelProfiles, initializeModelProfiles, saveModelProfile, deleteModelProfile, setActiveModelProfile, setModelSync, settingsFromProfile, type ModelProfile } from '../shared/model-profiles';
import { DEFAULT_SETTINGS, REST_POLL_INTERVAL } from '../shared/constants';
import {
  getSettings,
  setSettings,
  getVerifyState,
  setVerifyState,
  isWizardDone,
  setWizardDone,
  type VerifyState,
} from '../shared/storage';
import { probeRest, restConnFromSettings } from '../lib/localRest';
import { keyFingerprint } from '../lib/fingerprint';
import { llmOrigin } from '../lib/origin';
import {
  PANEL_SHORTCUT_META,
  DEFAULT_PANEL_SHORTCUTS,
  formatKeyCombo,
  validateCombo,
  type PanelShortcutAction,
} from '../shared/shortcuts';
import { Logo, Icon } from '../shared/ui/Icon';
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

/** 保存时就地校验的字段 → 所属分类（无效值定位到字段与分类） */
type ErrorField = 'llmBaseUrl' | 'llmModel' | 'restPort' | 'sessionRetentionDays';
const FIELD_CATEGORY: Record<ErrorField, CategoryId> = {
  llmBaseUrl: 'model',
  llmModel: 'model',
  restPort: 'obsidian',
  sessionRetentionDays: 'conversation',
};
const ERROR_ORDER: ErrorField[] = ['llmBaseUrl', 'llmModel', 'restPort', 'sessionRetentionDays'];

const REST_PLUGIN_MARKET = 'https://obsidian.md/plugins?search=local%20rest%20api';
const REST_PLUGIN_GITHUB = 'https://github.com/coddingtonbear/obsidian-local-rest-api';

const PROTOCOL_LABELS: Record<LlmProtocol, string> = {
  'chat-completions': 'OpenAI Chat Completions',
  responses: 'OpenAI Responses',
  messages: 'Anthropic Messages',
};
const ALL_PROTOCOLS: LlmProtocol[] = ['chat-completions', 'responses', 'messages'];

/** 厂家列表（需求 7）：按 provider 分组、provider+label 去重；协议是独立下拉不在列表中重复。
 *  MODEL_PRESETS 为静态数据，模块级计算一次。 */
const PLAN_GROUPS: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = (() => {
  const order: string[] = [];
  const byProvider = new Map<string, string[]>();
  for (const p of MODEL_PRESETS) {
    let labels = byProvider.get(p.provider);
    if (!labels) {
      labels = [];
      byProvider.set(p.provider, labels);
      order.push(p.provider);
    }
    if (!labels.includes(p.label)) labels.push(p.label);
  }
  return order.map((provider) => [provider, byProvider.get(provider)!] as const);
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
  if (!Number.isInteger(s.restPort) || s.restPort < 1 || s.restPort > 65535) {
    errors.restPort = '端口范围为 1–65535。';
  }
  if (!Number.isInteger(s.sessionRetentionDays) || s.sessionRetentionDays < 1 || s.sessionRetentionDays > 365) {
    errors.sessionRetentionDays = '请填写 1–365 的整数。';
  }
  return errors;
}

/** F4：数据发送范围说明（向导第③步与「AI 模型」分类共用，措辞如实不夸大） */
function DataScope() {
  return (
    <div class="data-scope" data-testid="data-scope">
      <b>数据发送范围</b>
      <ul>
        <li>网页问答：把当前页面的<b>标题、URL、正文摘录</b>（或你选中的文本）与<b>本会话对话历史</b>发送给你配置的 LLM 服务生成回答；</li>
        <li>B 站转笔记 / 网页归档：把<b>视频标题与字幕全文</b>（或归档正文）及你的<b>打标规则文件内容</b>发送给 LLM 服务；</li>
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
  const [snapshot, setSnapshot] = useState('');
  const [verify, setVerify] = useState<VerifyState>({});
  const [wizardStep, setWizardStep] = useState(0); // 0=常规页 1/2/3=向导步骤
  const [wizardError, setWizardError] = useState(''); // 向导完成失败的就地反馈（不再静默）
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

  // 确认层打开时先聚焦「取消」（设计规范第 3 节）；autoFocus 在动态插入时不可靠，显式聚焦
  useEffect(() => {
    (document.querySelector('[data-testid=btn-discard-cancel]') as HTMLElement | null)?.focus();
  }, [discardConfirm]);

  useEffect(() => {
    (async () => {
      let v = await getSettings();
      let loaded: ModelProfile | undefined;
      try {
        await initializeModelProfiles(v);
        const modelState = await getModelProfiles();
        setProfiles(modelState.profiles);
        setSyncModels(modelState.sync || !!modelState.pendingConsent);
        setStoredSyncModels(modelState.sync);
        setSyncPendingConsent(!!modelState.pendingConsent);
        setActiveProfileId(modelState.activeId);
        const profile = modelState.profiles.find(p => p.id === modelState.activeId);
        if (profile) {
          v = settingsFromProfile(v, profile);
          setProfileId(profile.id);
          setProfileName(profile.name);
          setProfileProvider(profile.provider);
          setProfileOriginal(profile);
          loaded = profile;
        }
      } catch (e) {
        setModelNotice(`模型配置迁移失败，原有设置仍在本机：${e instanceof Error ? e.message : String(e)}`);
      }
      // 指纹先于 setS 就绪，避免首帧用旧指纹闪现错误的验证状态
      const [llmFp, restFp] = await Promise.all([
        keyFingerprint(v.llmApiKey),
        keyFingerprint(v.restApiKey),
      ]);
      setLlmKeyFp({ key: v.llmApiKey, fp: llmFp });
      setRestKeyFp({ key: v.restApiKey, fp: restFp });
      setS(v);
      setSnapshot(JSON.stringify(v));
      loadPresetState(v.llmBaseUrl, v.llmProtocol ?? 'chat-completions', loaded?.provider);
      setVerify(await getVerifyState());
      const done = await isWizardDone();
      if (!v.llmApiKey.trim() && !done) setWizardStep(1); // F1：未配置且未走过向导 → 进入向导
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

  const dirty = !!s && (JSON.stringify(s) !== snapshot || (profileId !== '' && profileName !== (profileOriginal?.name ?? '')) || syncModels !== storedSyncModels || syncPendingConsent);
  const dirtyRef = useRef(dirty);
  const activeProfileRef = useRef(activeProfileId);
  const editingProfileRef = useRef(profileId);
  const settingsRef = useRef(s);
  dirtyRef.current = dirty;
  activeProfileRef.current = activeProfileId;
  editingProfileRef.current = profileId;
  settingsRef.current = s;

  useEffect(() => {
    const listener = (_changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area !== 'sync') return;
      void getModelProfiles().then(state => {
        setProfiles(state.profiles); setActiveProfileId(state.activeId);
        const selected = state.profiles.find(p => p.id === state.activeId);
        if (!dirtyRef.current && !activeProfileRef.current && selected && settingsRef.current) {
          const next = settingsFromProfile(settingsRef.current, selected);
          setS(next); setSnapshot(JSON.stringify(next)); setProfileId(selected.id);
          setProfileName(selected.name); setProfileProvider(selected.provider); setProfileOriginal(selected);
          loadPresetState(next.llmBaseUrl, next.llmProtocol ?? 'chat-completions', selected.provider);
        } else if (!dirtyRef.current && selected && editingProfileRef.current === selected.id && settingsRef.current) {
          const next = settingsFromProfile(settingsRef.current, selected);
          setS(next); setSnapshot(JSON.stringify(next)); setProfileName(selected.name); setProfileProvider(selected.provider); setProfileOriginal(selected);
          loadPresetState(next.llmBaseUrl, next.llmProtocol ?? 'chat-completions', selected.provider);
        } else if (!dirtyRef.current && activeProfileRef.current && !selected && settingsRef.current) {
          const next = { ...settingsRef.current, llmApiKey: '' };
          setS(next); setSnapshot(JSON.stringify(next)); setProfileId(''); setProfileName(''); setProfileOriginal(undefined);
          loadPresetState(next.llmBaseUrl, next.llmProtocol ?? 'chat-completions');
          setModelNotice('当前模型配置已从其他设备删除，请选择其他配置。');
        }
      }).catch(() => undefined);
    };
    chrome.storage.onChanged.addListener(listener);
    return () => chrome.storage.onChanged.removeListener(listener);
  }, []);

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
    setS((prev) => (prev ? { ...prev, [key]: value } : prev));
    setFieldErrors((prev) => {
      if (prev[key as ErrorField] === undefined) return prev;
      const next = { ...prev };
      delete next[key as ErrorField];
      return next;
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

  /** 需求 6：丢弃修改（回最近一次保存的快照）。原「撤销」按钮已移除，仅由丢弃确认层触发 */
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
  }

  function editProfile(p: ModelProfile) {
    const next = settingsFromProfile(JSON.parse(snapshot) as Settings, p);
    setS(next); setSnapshot(JSON.stringify(next)); setProfileId(p.id); setProfileName(p.name);
    setProfileProvider(p.provider); setProfileOriginal(p); setLlmTest({ phase: 'idle' });
    setKeyNotice('');
    loadPresetState(p.baseUrl, p.protocol, p.provider);
  }

  async function activateProfile(p: ModelProfile) {
    const origin = llmOrigin(p.baseUrl);
    try {
      if (origin && origin !== 'http://127.0.0.1' && !(await chrome.permissions.contains({ origins: [origin + '/*'] }))) {
        if (!(await chrome.permissions.request({ origins: [origin + '/*'] }))) {
          setModelNotice('未授予模型服务访问权限，请允许后重试。'); return;
        }
      }
      await setActiveModelProfile(p.id);
      const next = settingsFromProfile(JSON.parse(snapshot) as Settings, p);
      await setSettings(next);
      setS(next); setSnapshot(JSON.stringify(next)); setProfileId(p.id); setProfileName(p.name);
      setProfileProvider(p.provider); setProfileOriginal(p); setActiveProfileId(p.id); setLlmTest({ phase: 'idle' });
      setKeyNotice('');
      loadPresetState(p.baseUrl, p.protocol, p.provider);
      setModelNotice(`已切换到 ${p.name}`);
    } catch (e) { setModelNotice(`切换失败：${e instanceof Error ? e.message : String(e)}`); }
  }

  async function removeProfile(p: ModelProfile) {
    const currentActiveBeforeDelete = activeProfileId;
    try {
      await deleteModelProfile(p.id);
      const state = await refreshProfiles();
      const next = state.profiles.find(item => item.id === state.activeId);
      if (next) {
        const updated = settingsFromProfile(s!, next);
        await setSettings(updated); setS(updated); setSnapshot(JSON.stringify(updated));
        setProfileId(next.id); setProfileName(next.name); setProfileProvider(next.provider); setProfileOriginal(next);
        loadPresetState(updated.llmBaseUrl, updated.llmProtocol ?? 'chat-completions', next.provider);
      } else {
        const updated = { ...s!, llmApiKey: '' };
        await setSettings(updated); setS(updated); setSnapshot(JSON.stringify(updated));
        setProfileId(''); setProfileName(''); setProfileProvider('自定义'); setProfileOriginal(undefined);
        loadPresetState(updated.llmBaseUrl, updated.llmProtocol ?? 'chat-completions');
      }
      setModelNotice(p.id === currentActiveBeforeDelete ? '配置已删除，请选择其他配置。' : '配置已删除');
      setDeletingProfileId('');
    } catch (e) { setModelNotice(`删除失败：${e instanceof Error ? e.message : String(e)}`); }
  }

  function changeModelSync(enabled: boolean) { setSyncModels(enabled); }

  /** 新建配置（需求 1）：URL 与模型名初始为空，不默认填入任何厂家或模型 */
  function startNewProfile() {
    if (profiles.length >= 20) { setModelNotice('最多保存 20 份配置，请先删除一份。'); return; }
    const next = { ...(JSON.parse(snapshot) as Settings), llmApiKey: '', llmBaseUrl: '', llmModel: '', llmProtocol: 'chat-completions' as const };
    setS(next); setProfileId(''); setProfileName(''); setProfileProvider('自定义'); setProfileOriginal(undefined);
    setLlmTest({ phase: 'idle' }); setModelNotice('请选择厂家或手动填写，完成后点击保存设置。');
    setKeyNotice('');
    setPlanSel(null); setPlanSource('none'); setDetectedProvider(null); setUrlSource('empty');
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
    setS(next);
    setPlanSel({ provider, label }); setPlanSource('user'); setDetectedProvider(null);
    setUrlSource(keepManual ? 'manual' : 'preset');
    if (!profileName.trim()) setProfileName(label);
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
    setS(next);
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
    setS(next);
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
    setS(next);
    setUrlSource('preset');
    setLlmTest({ phase: 'idle' });
  }

  async function onTestLlm() {
    if (!s || llmTest.phase === 'testing') return;
    setLlmTest({ phase: 'testing' });
    const origin = llmOrigin(s.llmBaseUrl);
    if (origin && origin !== 'http://127.0.0.1') {
      try {
        const allowed = await chrome.permissions.contains({ origins: [origin + '/*'] }) || await chrome.permissions.request({ origins: [origin + '/*'] });
        if (!allowed) { setLlmTest({ phase: 'fail', message: '未授予模型服务访问权限' }); return; }
      } catch { setLlmTest({ phase: 'fail', message: '无法申请模型服务访问权限' }); return; }
    }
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
  }

  async function onTestConnection() {
    if (!s || test.phase === 'testing') return;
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
  }

  /** 保存（A3：先就地校验并定位；被拒/异常不阻断其余保存）。
   *  opts.allowEmptyLlm：向导跳过路径豁免空 AI 字段（语义见 validateSettings）。 */
  async function persistSettings(opts?: { allowEmptyLlm?: boolean }): Promise<SaveState> {
    if (!s) return { phase: 'idle' };
    // A3：无效值就地反馈并定位到字段与所属分类，不落盘
    const errors = validateSettings(s, opts);
    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      const first = ERROR_ORDER.find((k) => errors[k]);
      if (first) {
        if (wizardStep === 0) setActive(FIELD_CATEGORY[first]);
        setTimeout(() => {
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
      if (s.llmBaseUrl.trim() && !origin) {
        warn = `Base URL「${s.llmBaseUrl}」不是合法的 http(s) 地址，AI 功能将不可用`;
      } else if (s.llmApiKey.trim() && origin && origin !== 'http://127.0.0.1') {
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
      if (s.llmApiKey.trim() || profileId) {
        const providerName = planSel?.provider ?? detectedProvider ?? (profileProvider.trim() || '自定义');
        const p: ModelProfile = { id: profileId || crypto.randomUUID(), name: profileName.trim() || s.llmModel.trim(), provider: providerName, protocol: s.llmProtocol ?? 'chat-completions', baseUrl: s.llmBaseUrl.trim(), apiKey: s.llmApiKey, model: s.llmModel.trim() };
        await saveModelProfile(p, profileOriginal);
        if (!activeProfileId) { await setActiveModelProfile(p.id); setActiveProfileId(p.id); }
        setProfileId(p.id); setProfileName(p.name); setProfileProvider(providerName); setProfileOriginal(p);
      }
      if (syncModels && !(await getModelProfiles()).sync) await setModelSync(true);
      await refreshProfiles();
      await setSettings(s);
      setSnapshot(JSON.stringify(s));
      const st: SaveState = warn
        ? { phase: 'fail', message: `已保存，但注意：${warn}` }
        : { phase: 'ok', message: '设置已保存' };
      setSave(st);
      return st;
    } catch (e) {
      const st: SaveState = { phase: 'fail', message: `保存失败：${e instanceof Error ? e.message : String(e)}` };
      setSave(st);
      return st;
    }
  }

  /** F1：向导「开始使用」= 保存 + 标记向导完成。
   *  两条路径：AI 测试通过（llmTest ok）→ 完整校验保存；跳过路径（用户明确声明暂不
   *  配置 AI）→ 空地址/模型豁免校验，完成动作不被静默拦截。任何失败都就地反馈
   *  （wizardError），不再静默停留第③步；字段级错误返回对应向导步骤并定位字段。 */
  async function finishWizard() {
    if (!s) return;
    setWizardError('');
    const allowEmptyLlm = llmTest.phase !== 'ok';
    const result = await persistSettings({ allowEmptyLlm });
    if (result.phase === 'fail' && !result.message.startsWith('已保存')) {
      setWizardError(result.message); // 保存异常就地反馈
      return;
    }
    if (result.phase === 'ok' || result.phase === 'fail') {
      // ok = 已保存；fail 但以「已保存，但注意」开头 = 已保存且带权限等警示
      await setWizardDone();
      setWizardStep(0);
      return;
    }
    // idle：校验未通过。显示第一条错误，返回字段所属向导步骤并定位（第③步无字段可定位）
    const errors = validateSettings(s, { allowEmptyLlm });
    const first = ERROR_ORDER.find((k) => errors[k]);
    setWizardError(first ? errors[first]! : '存在无效的设置项，请修正后再完成。');
    if (first) {
      setWizardStep(first === 'restPort' ? 2 : 1);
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
  const llmChip = !verify.llm ? (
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
            <p class="wiz-desc">选择厂家／套餐或手动填写接口信息，填好后可测试模型连接。</p>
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
                disabled={llmTest.phase !== 'ok'}
                onClick={() => setWizardStep(2)}
              >
                下一步 →
              </button>
              <button class="secondary" data-testid="btn-wizard-skip-llm" onClick={() => setWizardStep(2)}>
                暂时跳过，稍后配置
              </button>
            </div>
          </section>
        )}

        {wizardStep === 2 && (
          <section class="wiz-card">
            <h2>2 · 连接 Obsidian · Local REST API</h2>
            <p class="wiz-desc">笔记写入 Obsidian 需要本机 Local REST API 插件；可先跳过，仅使用 AI 问答。</p>
            <RestFields s={s} patchField={patchField} errors={fieldErrors} test={test} onTestConnection={onTestConnection} setTest={setTest} />
            <div class="wiz-actions">
              <button
                class="primary"
                data-testid="btn-wizard-next"
                disabled={test.phase !== 'ok'}
                onClick={() => setWizardStep(3)}
              >
                下一步 →
              </button>
              <button class="secondary" data-testid="btn-wizard-skip-rest" onClick={() => setWizardStep(3)}>
                跳过，仅使用 AI 问答
              </button>
            </div>
          </section>
        )}

        {wizardStep === 3 && (
          <section class="wiz-card">
            <h2>3 · 完成</h2>
            {llmTest.phase !== 'ok' && (
              <p class="wiz-desc" data-testid="wizard-skip-note" style={{ color: 'var(--ps-text-secondary)' }}>
                本轮跳过了 AI 连接：完成向导后可随时在「设置 → AI 模型」中配置厂家、地址与密钥。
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
            {/* 需求 10：紧凑卡片列表；默认最多 3 份、使用中置顶，可展开全部/收起 */}
            <div aria-label="已保存的模型配置" data-testid="profile-list">
              {shownProfiles.map(p => (
                <div
                  class="profile-card"
                  key={p.id}
                  data-testid="profile-card"
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '12px',
                    border: '1px solid var(--ps-border-default)',
                    borderRadius: '10px',
                    padding: '11px 14px',
                    marginBottom: '10px',
                    background: activeProfileId === p.id ? 'var(--ps-surface-inset)' : 'var(--ps-surface-panel)',
                  }}
                >
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                      <b style={{ fontWeight: 500, fontSize: 'var(--ps-font-body)' }}>{p.name}</b>
                      {activeProfileId === p.id && <span style={badgeStyle} data-testid="profile-active">使用中</span>}
                    </div>
                    <div style={{ fontSize: 'var(--ps-font-caption)', color: 'var(--ps-text-secondary)', marginTop: '3px', overflowWrap: 'anywhere' }}>
                      {p.provider || '自定义'} · {p.model || '未填模型名'}
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap', flex: 'none' }}>
                    {activeProfileId !== p.id && cardAction('切换', 'profile-switch', () => withDirtyGuard(() => void activateProfile(p), `切换到「${p.name}」`))}
                    {cardAction('编辑', 'profile-edit', () => withDirtyGuard(() => editProfile(p), `编辑「${p.name}」`))}
                    {deletingProfileId !== p.id
                      ? cardAction('删除', 'profile-delete', () => setDeletingProfileId(p.id))
                      : <span role="group" aria-label={`确认删除${p.name}`} style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                          <span style={{ fontSize: 'var(--ps-font-caption)', color: 'var(--ps-status-error-strong)' }}>确认删除？{syncModels ? '删除会同步到其他设备。' : '仅删除本机配置。'}</span>
                          <button type="button" class="small-action" autoFocus data-testid="profile-delete-cancel" onClick={() => setDeletingProfileId('')}>取消</button>
                          <button type="button" class="small-action" data-testid="profile-delete-confirm" style={{ color: 'var(--ps-status-error-strong)' }} onClick={() => withDirtyGuard(() => void removeProfile(p), `删除「${p.name}」`)}>确认删除</button>
                        </span>}
                  </div>
                </div>
              ))}
              {profiles.length === 0 && <p class="hint" data-testid="profile-empty">还没有已保存的模型配置，可在下方添加。</p>}
            </div>
            {profiles.length > 3 && (
              <button type="button" class="text-button" data-testid="btn-profile-toggle" style={{ marginTop: '2px' }} onClick={() => setShowAllProfiles((v) => !v)}>
                {showAllProfiles ? '收起' : `展开全部（共 ${profiles.length} 份）`}
              </button>
            )}
            {profiles.length > 3 && !showAllProfiles && (
              <p class="hint">默认显示当前使用的配置在内的 3 份，展开可查看全部。</p>
            )}
            <div style={{ marginTop: '12px' }}>
              <button type="button" class="secondary" onClick={() => withDirtyGuard(startNewProfile, '添加新配置')} disabled={profiles.length >= 20}>添加模型配置</button>
            </div>
            <p class="hint">最多保存 20 份；可编辑或删除已保存配置。</p>
            <label><input type="checkbox" checked={syncModels} onChange={e => changeModelSync((e.currentTarget as HTMLInputElement).checked)} /> 通过浏览器同步模型配置（含 API Key）</label>
            <p class="hint">同步由浏览器服务完成，书童不在自己的服务器保存配置。关闭后此设备保留本地副本，其他设备的配置不受影响。</p>
            {modelNotice && <p role="status">{modelNotice}</p>}
            <FieldGroup id="setting-modelName" label="配置名称"><input id="setting-modelName" class="field" value={profileName} onInput={e => setProfileName((e.currentTarget as HTMLInputElement).value)} placeholder="例如：工作用 DeepSeek" /></FieldGroup>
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
            {sectionTitle('笔记与归档', '确定笔记写到哪里，以及如何整理和确认。')}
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
            <FieldGroup
              id="setting-tagRulesPath"
              label="打标规则文件路径"
              hint="选填。留空时跳过打标；填写后按知识库内的规则文件生成标签与双链。"
            >
              <input
                class="field"
                type="text"
                id="setting-tagRulesPath"
                data-testid="tag-rules-path"
                value={s.tagRulesPath}
                placeholder="例如：00_Rules/打标规则.md"
                onInput={(e) => patchField('tagRulesPath', (e.target as HTMLInputElement).value)}
              />
              <p class="hint">该文件需放在 vault 内，内容为自定义打标/双链规则，将由 AI 读取并执行。</p>
            </FieldGroup>
            <div class="toggle-list">
              <ToggleRow
                id="setting-previewBeforeWrite"
                label="写入前预览确认"
                desc="转写/归档完成后停在「待确认」，在任务台预览/修改后再写入；关闭则直接写入 Obsidian。"
                testid="preview-before-write"
                checked={s.previewBeforeWrite}
                onChange={(v) => patchField('previewBeforeWrite', v)}
              />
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
                desc="提醒草稿就绪、写入完成、失败或等待连接；默认关闭，状态由悬浮球角标显示。"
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
          {save.phase === 'ok' && `✓ ${save.message}`}
          {save.phase === 'fail' && `✗ ${save.message}`}
        </div>
        <div class="savebar-actions">
          <button class="primary" data-testid="btn-save" onClick={() => void persistSettings()} disabled={save.phase === 'saving'}>
            {save.phase === 'saving' ? '保存中…' : '保存设置'}
          </button>
        </div>
      </footer>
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

/** 浮窗内快捷键：动作 id → 生效键位。未配置用默认；'' = 已禁用 */
function effectiveCombo(s: Settings, id: PanelShortcutAction): string | null {
  const v = s.panelShortcuts?.[id];
  return v === undefined ? DEFAULT_PANEL_SHORTCUTS[id] : v || null;
}

/** 快捷键分类：浮窗内键位录制（校验 + 冲突检测）、恢复/禁用与浏览器级命令展示 */
function ShortcutsCard({ s, patch }: { s: Settings; patch: (p: Partial<Settings>) => void }) {
  const [recording, setRecording] = useState<PanelShortcutAction | null>(null);
  const [err, setErr] = useState<{ id: PanelShortcutAction; msg: string } | null>(null);
  const [browserCommands, setBrowserCommands] = useState<chrome.commands.Command[]>([]);
  const [showAddress, setShowAddress] = useState(false);
  const [copied, setCopied] = useState('');
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    // 展示浏览器级命令的实际绑定（用户可能在浏览器快捷键页改过）
    void chrome.commands
      .getAll()
      .then((cmds) => setBrowserCommands(cmds.filter((c) => !!c.name)))
      .catch(() => setBrowserCommands([]));
  }, []);

  // 录制：Esc 取消（Esc 本身用「恢复」默认即可绑回），其余组合校验后写入待保存设置
  useEffect(() => {
    if (!recording) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') {
        setRecording(null);
        return;
      }
      const combo = formatKeyCombo(e);
      if (!combo) return; // 纯修饰键：继续等待主键
      let msg = validateCombo(combo);
      if (!msg) {
        const other = PANEL_SHORTCUT_META.find((m) => m.id !== recording && effectiveCombo(s, m.id) === combo);
        if (other) msg = `与「${other.label}」冲突`;
      }
      if (!msg) {
        const bc = browserCommands.find((c) => c.shortcut && c.shortcut === combo);
        if (bc) msg = `与浏览器级命令「${bc.description}」冲突（浏览器先消费该键，浮窗收不到）`;
      }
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

  return (
    <>
      <p class="shortcuts-info">
        浮窗快捷键只在浮窗内生效（不劫持页面与 B 站播放器按键）。点击键位后录入组合键，按 Esc 取消录入；修改后点击底部「保存设置」。
      </p>
      <div class="hk-list" data-testid="shortcut-list">
        {PANEL_SHORTCUT_META.map((meta) => {
          const cur = effectiveCombo(s, meta.id);
          const rec = recording === meta.id;
          return (
            <div class="shortcut-row" key={meta.id} data-testid={`hk-row-${meta.id}`}>
              <div class="shortcut-info">
                <b>{meta.label}</b>
                <p>{meta.desc}</p>
                {err?.id === meta.id && (
                  <span class="shortcut-error" role="alert" data-testid="hk-err">
                    ✗ {err.msg}
                  </span>
                )}
              </div>
              <button
                type="button"
                class={`key-button${rec ? ' recording' : ''}${cur ? '' : ' off'}`}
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
        <p class="shortcuts-info">任何页面均可使用，由浏览器统一管理。</p>
        <div class="browser-command" data-testid="browser-commands">
          {browserCommands.map((c) => (
            <div class="browser-command-row" key={c.name}>
              <span>{c.description ?? c.name}</span>
              <kbd>{c.shortcut || '未设置'}</kbd>
            </div>
          ))}
          {browserCommands.length === 0 && <p>读取命令列表失败，请到浏览器快捷键页查看</p>}
        </div>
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
        <FieldGroup id="setting-llmApiKey" label="模型 API Key" hint="调用时发送给配置的模型服务；开启同步时由浏览器同步到其他设备。">
          <div class="input-with-action">
            <input
              class="field"
              type={showKey ? 'text' : 'password'}
              id="setting-llmApiKey"
              data-testid="llm-api-key"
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
          <input
            class="field"
            type="text"
            id="setting-llmModel"
            data-testid="llm-model"
            list="model-id-options"
            aria-invalid={errors.llmModel ? 'true' : undefined}
            value={s.llmModel}
            placeholder="从候选中选择，或直接输入模型名"
            onInput={(e) => patchField('llmModel', (e.target as HTMLInputElement).value)}
          />
          {/* 需求 9：候选已按模型 ID 去重（同入口多套餐共用地址时不再重复展开） */}
          <datalist id="model-id-options">{candidates.map(name => <option key={name} value={name} />)}</datalist>
        </FieldGroup>
      </div>
      <div class="test-line">
        <button class="secondary" data-testid="btn-llm-test" onClick={onTestLlm} disabled={llmTest.phase === 'testing'}>
          {llmTest.phase === 'testing' ? '测试中…' : '测试模型连接'}
        </button>
        {llmTest.phase === 'ok' && <TestBanner ok message={/连接成功/.test(llmTest.message) ? llmTest.message : `连接成功 · ${llmTest.message}`} testid="llm-test-result" />}
        {llmTest.phase === 'fail' && <TestBanner ok={false} message={llmTest.message} testid="llm-test-result" />}
      </div>
    </>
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
