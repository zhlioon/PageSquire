// 设置页：F1 首次配置向导（无 LLM key 时进入）/ 常规设置页
// F2 高级设置折叠 · F3 未保存脏标记 + 连接验证状态持久化 · F4 数据发送范围说明
import { useEffect, useState } from 'preact/hooks';
import type { Settings } from '../shared/types';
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
import './styles.css';

type TestState =
  | { phase: 'idle' }
  | { phase: 'testing' }
  | { phase: 'ok'; message: string }
  | { phase: 'fail'; kind: 'unreachable' | 'unauthorized' | 'error'; message: string };

type SaveState = { phase: 'idle' | 'saving' } | { phase: 'ok'; message: string } | { phase: 'fail'; message: string };

/** 当前输入框 key 的指纹缓存：key 为算指纹时的原文。
 *  key 与当前输入不一致（正在输入/刚修改）→ 直接视为已修改，不等异步哈希完成，
 *  保证"输入框变化即刻转待重新验证"；指纹就绪后再做精确比对。 */
type KeyFp = { key: string; fp: string };

const REST_PLUGIN_MARKET = 'https://obsidian.md/plugins?search=local%20rest%20api';
const REST_PLUGIN_GITHUB = 'https://github.com/coddingtonbear/obsidian-local-rest-api';

/** F4：数据发送范围说明（向导第③步与设置页 LLM 卡片共用，措辞如实不夸大） */
function DataScope() {
  return (
    <div class="data-scope" data-testid="data-scope">
      <b>数据发送范围</b>
      <ul>
        <li>网页问答：把当前页面的<b>标题、URL、正文摘录</b>（或你选中的文本）与<b>本会话对话历史</b>发送给你配置的 LLM 服务生成回答；</li>
        <li>B 站转笔记 / 网页归档：把<b>视频标题与字幕全文</b>（或归档正文）及你的<b>打标规则文件内容</b>发送给 LLM 服务；</li>
        <li>API Key 仅用于向你配置的 LLM 服务鉴权，不会发送给其他任何一方；</li>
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

export function App() {
  const [s, setS] = useState<Settings | null>(null);
  const [snapshot, setSnapshot] = useState('');
  const [verify, setVerify] = useState<VerifyState>({});
  const [wizardStep, setWizardStep] = useState(0); // 0=常规页 1/2/3=向导步骤
  const [test, setTest] = useState<TestState>({ phase: 'idle' });
  const [llmTest, setLlmTest] = useState<{ phase: 'idle' | 'testing' } | { phase: 'ok' | 'fail'; message: string }>({ phase: 'idle' });
  const [save, setSave] = useState<SaveState>({ phase: 'idle' });
  const [llmKeyFp, setLlmKeyFp] = useState<KeyFp | null>(null);
  const [restKeyFp, setRestKeyFp] = useState<KeyFp | null>(null);

  useEffect(() => {
    (async () => {
      const v = await getSettings();
      // 指纹先于 setS 就绪，避免首帧用旧指纹闪现错误的验证状态
      const [llmFp, restFp] = await Promise.all([
        keyFingerprint(v.llmApiKey),
        keyFingerprint(v.restApiKey),
      ]);
      setLlmKeyFp({ key: v.llmApiKey, fp: llmFp });
      setRestKeyFp({ key: v.restApiKey, fp: restFp });
      setS(v);
      setSnapshot(JSON.stringify(v));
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

  const dirty = !!s && JSON.stringify(s) !== snapshot;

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

  if (!s) return <div class="page"><p class="sub">加载设置中…</p></div>;

  const patch = (p: Partial<Settings>) => {
    if (s) setS({ ...s, ...p });
    // 相关字段变化 → 验证状态转"待重新验证"由展示层按 verify 记录与当前字段比对得出
  };

  async function onTestLlm() {
    if (!s || llmTest.phase === 'testing') return;
    setLlmTest({ phase: 'testing' });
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

  /** 保存（含 LLM 域名动态权限申请；被拒不阻断其余保存） */
  async function persistSettings(): Promise<SaveState> {
    if (!s) return { phase: 'idle' };
    setSave({ phase: 'saving' });
    try {
      let warn: string | null = null;
      const origin = llmOrigin(s.llmBaseUrl);
      if (s.llmBaseUrl.trim() && !origin) {
        warn = `Base URL「${s.llmBaseUrl}」不是合法的 http(s) 地址，AI 功能将不可用`;
      } else if (origin && origin !== 'http://127.0.0.1') {
        const granted = await chrome.permissions.request({ origins: [origin + '/*'] });
        if (!granted) warn = `未授予访问 LLM 服务（${origin}）的权限，AI 功能将不可用，其余设置已保存`;
      }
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

  /** F1：向导「开始使用」= 保存 + 标记向导完成 */
  async function finishWizard() {
    await persistSettings();
    await setWizardDone();
    setWizardStep(0);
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

  // ============================ F1 首次配置向导 ============================
  if (wizardStep > 0) {
    const steps = ['连接 AI', '连接 Obsidian', '完成'];
    return (
      <div class="page" data-testid="opt-wizard">
        <header class="page-head">
          <h1>
            <img src="/icons/icon48.png" alt="" />
            书童 PageSquire · 首次配置
          </h1>
          <p class="sub">连接模型与笔记库，开始在网页中阅读和记录。</p>
        </header>
        <div class="wiz-steps">
          {steps.map((label, i) => (
            <span key={i} class={`wiz-step${wizardStep === i + 1 ? ' cur' : wizardStep > i + 1 ? ' done' : ''}`}>
              {wizardStep > i + 1 ? '✓' : i + 1}. {label}
            </span>
          ))}
        </div>

        {wizardStep === 1 && (
          <section class="card">
            <h2><span class="no">1</span> 连接 AI 模型（LLM）</h2>
            <p class="sub" style="margin-bottom:8px">填写 OpenAI 兼容接口信息；填好后点「测试 LLM 连接」，通过即可进入下一步。</p>
            <LlmFields s={s} patch={patch} llmTest={llmTest} onTestLlm={onTestLlm} />
            <div class="wiz-actions">
              <button
                class="btn"
                data-testid="btn-wizard-next"
                disabled={llmTest.phase !== 'ok'}
                onClick={() => setWizardStep(2)}
              >
                下一步 →
              </button>
              <button class="btn ghost" data-testid="btn-wizard-skip-llm" onClick={() => setWizardStep(2)}>
                暂时跳过，稍后配置
              </button>
            </div>
          </section>
        )}

        {wizardStep === 2 && (
          <section class="card">
            <h2><span class="no">2</span> 连接 Obsidian · Local REST API</h2>
            <p class="sub" style="margin-bottom:8px">笔记写入 Obsidian 需要本机 Local REST API 插件；可先跳过，仅使用 AI 问答。</p>
            <RestFields s={s} patch={patch} test={test} onTestConnection={onTestConnection} setTest={setTest} />
            <div class="wiz-actions">
              <button
                class="btn"
                data-testid="btn-wizard-next"
                disabled={test.phase !== 'ok'}
                onClick={() => setWizardStep(3)}
              >
                下一步 →
              </button>
              <button class="btn ghost" data-testid="btn-wizard-skip-rest" onClick={() => setWizardStep(3)}>
                跳过，仅使用 AI 问答
              </button>
            </div>
          </section>
        )}

        {wizardStep === 3 && (
          <section class="card">
            <h2><span class="no">3</span> 完成</h2>
            <DataScope />
            <div class="wiz-actions">
              <button class="btn" data-testid="btn-wizard-finish" onClick={finishWizard}>
                开始使用
              </button>
            </div>
          </section>
        )}
      </div>
    );
  }

  // ============================ 常规设置页（F2/F3/F4） ============================
  return (
    <div class="page">
      <header class="page-head">
        <h1>
          <img src="/icons/icon48.png" alt="" />
          书童 PageSquire · 设置
        </h1>
        <p class="sub">浏览器 AI 助手 · 答疑 · 笔记落入 Obsidian</p>
      </header>

      <section class="card">
        <h2><span class="no">1</span> AI 模型（LLM）</h2>
        <LlmFields s={s} patch={patch} llmTest={llmTest} onTestLlm={onTestLlm} />
        {llmVerified && (
          <div class={`verify${llmVerified.stale ? ' stale' : ''}`} data-testid="verify-llm">
            {llmVerified.text}
          </div>
        )}
        <DataScope />
      </section>

      <section class="card">
        <h2><span class="no">2</span> Obsidian · Local REST API</h2>
        <RestFields s={s} patch={patch} test={test} onTestConnection={onTestConnection} setTest={setTest} />
        {restVerified && (
          <div class={`verify${restVerified.stale ? ' stale' : ''}`} data-testid="verify-rest">
            {restVerified.text}
          </div>
        )}
      </section>

      <section class="card">
        <h2><span class="no">3</span> 快捷键</h2>
        <p class="sub" style="margin-bottom:8px">
          浮窗内快捷键仅在浮窗展开、且按键发生在浮窗内时生效（不劫持页面与 B 站播放器按键）；
          浏览器级快捷键在任何页面生效。修改后需点底部「保存设置」。
        </p>
        <ShortcutsCard s={s} patch={patch} />
      </section>

      {/* F2：高级设置折叠区（默认收起；内部 testid 不变） */}
      <details class="card advanced" data-testid="advanced-section">
        <summary>高级设置（笔记目录 · 打标 · 归档 · 提示词 · 会话）</summary>
        <div class="advanced-body">
          <div class="field">
            <label>笔记目标目录 <span class="hint">vault 内相对路径</span></label>
            <input
              type="text"
              data-testid="note-dir"
              value={s.noteDir}
              placeholder={DEFAULT_SETTINGS.noteDir}
              onInput={(e) => patch({ noteDir: (e.target as HTMLInputElement).value })}
            />
          </div>
          <div class="field">
            <label>打标规则文件路径 <span class="hint">可空；为空则跳过打标直接存原文</span></label>
            <input
              type="text"
              data-testid="tag-rules-path"
              value={s.tagRulesPath}
              placeholder="例如：00_Rules/打标规则.md"
              onInput={(e) => patch({ tagRulesPath: (e.target as HTMLInputElement).value })}
            />
            <div class="desc">该文件需放在 vault 内，内容为自定义打标/双链规则，将由 AI 读取并执行。</div>
          </div>
          <div class="field">
            <label>Vault 名称 <span class="hint">可空；用于"打开笔记"一键直达</span></label>
            <input
              type="text"
              data-testid="obsidian-vault-name"
              value={s.obsidianVaultName ?? ''}
              placeholder="例如：Personal_knowledge_base（Obsidian 左下角显示的库名）"
              onInput={(e) => patch({ obsidianVaultName: (e.target as HTMLInputElement).value })}
            />
            <div class="desc">
              填写后任务台/浮窗的「打开笔记」会用 obsidian:// 协议直接在 Obsidian 中打开对应笔记；
              留空则点击时复制笔记路径（需手动到 Obsidian 定位）。仅对本机已安装 Obsidian 有效。
            </div>
          </div>
          <label class="checkline">
            <input
              type="checkbox"
              data-testid="preview-before-write"
              checked={s.previewBeforeWrite}
              onChange={(e) => patch({ previewBeforeWrite: (e.target as HTMLInputElement).checked })}
            />
            写入前预览确认（转写/归档完成后停在「待确认」，在任务台预览/修改后再写入；关闭则直接写入 Obsidian）
          </label>
          <label class="checkline">
            <input
              type="checkbox"
              data-testid="task-notifications"
              checked={s.taskNotifications}
              onChange={(e) => patch({ taskNotifications: (e.target as HTMLInputElement).checked })}
            />
            任务系统通知（默认关——状态由悬浮球角标显示）
          </label>
          <label class="checkline">
            <input
              type="checkbox"
              data-testid="archive-raw"
              checked={s.archiveRawSubtitle}
              onChange={(e) => patch({ archiveRawSubtitle: (e.target as HTMLInputElement).checked })}
            />
            转笔记时同步归档原始字幕（存为 <code>.ps-raw/</code> 下的附属文件）
          </label>
          <div class="field" style="margin-top:8px">
            <label>转写提示词覆盖 <span class="hint">可空；为空使用内置提示词</span></label>
            <textarea
              data-testid="transcribe-prompt"
              value={s.transcribePromptOverride}
              placeholder="留空即可。如需自定义“字幕→书面笔记”的转写风格，在此填写完整提示词。"
              onInput={(e) => patch({ transcribePromptOverride: (e.target as HTMLTextAreaElement).value })}
            />
          </div>
          <div class="row">
            <div class="field" style="max-width:260px">
              <label>会话自动清理天数</label>
              <input
                type="number"
                data-testid="retention-days"
                min={1}
                max={365}
                value={s.sessionRetentionDays}
                onInput={(e) => patch({ sessionRetentionDays: Math.max(1, Number((e.target as HTMLInputElement).value) || 30) })}
              />
            </div>
            <label class="checkline" style="align-self:flex-end">
              <input
                type="checkbox"
                data-testid="auto-expand"
                checked={s.autoExpand}
                onChange={(e) => patch({ autoExpand: (e.target as HTMLInputElement).checked })}
              />
              浮窗自动展开（切换页面后自动重新呼出）
            </label>
          </div>
          <div>
            <label class="checkline">
              <input
                type="checkbox"
                data-testid="session-per-tab"
                checked={s.sessionPerTab}
                onChange={(e) => patch({ sessionPerTab: (e.target as HTMLInputElement).checked })}
              />
              新页面自动开新会话（每个标签页独立会话）
            </label>
            <div class="desc" style="margin-left:24px;font-size:12px;color:var(--muted)">
              开启后新标签页首次打开浮窗为空白会话，同一标签页刷新/站内跳转继续原会话，跨页续聊见空白页「继续最近会话」；关闭则所有页面共用当前会话。
            </div>
          </div>
        </div>
      </details>

      <div class="actions">
        <button class="btn" data-testid="btn-save" onClick={() => void persistSettings()} disabled={save.phase === 'saving'}>
          {save.phase === 'saving' ? '保存中…' : '保存设置'}
        </button>
        {dirty && (
          <span class="dirty" data-testid="dirty-mark">● 有未保存的修改</span>
        )}
        <div class={`status ${save.phase === 'ok' ? 'ok' : save.phase === 'fail' ? 'err' : ''}`}>
          {save.phase === 'ok' && `✓ ${save.message}`}
          {save.phase === 'fail' && `✗ ${save.message}`}
        </div>
      </div>
    </div>
  );
}

/** 浮窗内快捷键：动作 id → 生效键位。未配置用默认；'' = 已禁用 */
function effectiveCombo(s: Settings, id: PanelShortcutAction): string | null {
  const v = s.panelShortcuts?.[id];
  return v === undefined ? DEFAULT_PANEL_SHORTCUTS[id] : v || null;
}

/** 快捷键卡片：浮窗内键位录制（校验 + 冲突检测）与浏览器级命令展示 */
function ShortcutsCard({ s, patch }: { s: Settings; patch: (p: Partial<Settings>) => void }) {
  const [recording, setRecording] = useState<PanelShortcutAction | null>(null);
  const [err, setErr] = useState<{ id: PanelShortcutAction; msg: string } | null>(null);
  const [browserCommands, setBrowserCommands] = useState<chrome.commands.Command[]>([]);

  useEffect(() => {
    // 展示浏览器级命令的实际绑定（用户可能在浏览器快捷键页改过）
    void chrome.commands
      .getAll()
      .then((cmds) => setBrowserCommands(cmds.filter((c) => !!c.name)))
      .catch(() => setBrowserCommands([]));
  }, []);

  // 录制：Esc 取消（Esc 本身用「↺」恢复默认即可绑回），其余组合校验后写入待保存设置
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

  return (
    <>
      <div class="hk-list" data-testid="shortcut-list">
        {PANEL_SHORTCUT_META.map((meta) => {
          const cur = effectiveCombo(s, meta.id);
          const rec = recording === meta.id;
          return (
            <div class="hk-row" key={meta.id} data-testid={`hk-row-${meta.id}`}>
              <div class="hk-info">
                <b>{meta.label}</b>
                <div class="desc">{meta.desc}</div>
                {err?.id === meta.id && (
                  <div class="hk-err" data-testid="hk-err">
                    ✗ {err.msg}
                  </div>
                )}
              </div>
              <button
                class={`hk-key${rec ? ' rec' : ''}${cur ? '' : ' off'}`}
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
                {rec ? '按下新组合键…' : (cur ?? '未设置')}
              </button>
              <button
                class="mini"
                title="恢复默认键位"
                onClick={() => {
                  setErr(null);
                  const next = { ...s.panelShortcuts };
                  delete next[meta.id];
                  patch({ panelShortcuts: next });
                }}
              >
                ↺
              </button>
              <button
                class="mini"
                title="禁用该动作的快捷键"
                onClick={() => {
                  setErr(null);
                  patch({ panelShortcuts: { ...s.panelShortcuts, [meta.id]: '' } });
                }}
              >
                ✕
              </button>
            </div>
          );
        })}
      </div>
      <div class="hk-actions">
        <button
          class="btn ghost small"
          onClick={() => {
            setErr(null);
            patch({ panelShortcuts: {} });
          }}
        >
          全部恢复默认
        </button>
        <span class="hk-tip">✕ = 禁用；↺ = 恢复默认；要绑 Esc 请用 ↺（录制时 Esc 用于取消）</span>
      </div>
      <div class="hk-browser" data-testid="browser-commands">
        <b>浏览器级快捷键</b>（任何页面生效；由浏览器统一管理，扩展无法代改）
        <ul>
          {browserCommands.map((c) => (
            <li key={c.name}>
              {c.description ?? c.name} — <kbd>{c.shortcut || '未设置'}</kbd>
            </li>
          ))}
          {browserCommands.length === 0 && <li>读取命令列表失败，请到浏览器快捷键页查看</li>}
        </ul>
        <button class="btn ghost small" data-testid="btn-open-browser-shortcuts" onClick={openBrowserShortcuts}>
          打开浏览器快捷键设置
        </button>
        <span class="hk-tip">
          若未自动打开：Edge 访问 edge://extensions/shortcuts，Chrome 访问 chrome://extensions/shortcuts
        </span>
      </div>
    </>
  );
}

/** LLM 三项 + 测试按钮（向导①与常规页共用，testid 复用） */
function LlmFields({
  s,
  patch,
  llmTest,
  onTestLlm,
}: {
  s: Settings;
  patch: (p: Partial<Settings>) => void;
  llmTest: { phase: 'idle' | 'testing' } | { phase: 'ok' | 'fail'; message: string };
  onTestLlm: () => void;
}) {
  return (
    <>
      <div class="field">
        <label>Base URL <span class="hint">OpenAI 兼容接口地址</span></label>
        <input
          type="text"
          data-testid="llm-base-url"
          value={s.llmBaseUrl}
          placeholder={DEFAULT_SETTINGS.llmBaseUrl}
          onInput={(e) => patch({ llmBaseUrl: (e.target as HTMLInputElement).value })}
        />
      </div>
      <div class="field">
        <label>API Key</label>
        <input
          type="password"
          data-testid="llm-api-key"
          value={s.llmApiKey}
          placeholder="在此填入你的 API Key"
          autocomplete="off"
          onInput={(e) => patch({ llmApiKey: (e.target as HTMLInputElement).value })}
        />
        <div class="desc">仅保存在本机浏览器扩展存储中，不会上传给任何第三方。</div>
      </div>
      <div class="field">
        <label>模型名</label>
        <input
          type="text"
          data-testid="llm-model"
          value={s.llmModel}
          placeholder={DEFAULT_SETTINGS.llmModel}
          onInput={(e) => patch({ llmModel: (e.target as HTMLInputElement).value })}
        />
        <div class="desc">思考型模型亦可，浮窗仅展示正式回答（不展示思考过程）。</div>
      </div>
      <button class="btn ghost" data-testid="btn-llm-test" onClick={onTestLlm} disabled={llmTest.phase === 'testing'}>
        {llmTest.phase === 'testing' ? '测试中…' : '测试 LLM 连接'}
      </button>
      {llmTest.phase === 'ok' && <div class="test-result ok" data-testid="llm-test-result">✓ {llmTest.message}</div>}
      {llmTest.phase === 'fail' && (
        <div class="test-result err" data-testid="llm-test-result">✗ {llmTest.message}</div>
      )}
    </>
  );
}

/** REST 两项 + 测试按钮 + 安装引导（向导②与常规页共用，testid 复用） */
function RestFields({
  s,
  patch,
  test,
  onTestConnection,
  setTest,
}: {
  s: Settings;
  patch: (p: Partial<Settings>) => void;
  test: TestState;
  onTestConnection: () => void;
  setTest: (t: TestState) => void;
}) {
  // Local REST 不可达时持续轮询，装好后自动转为可用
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
      <div class="row">
        <div class="field" style="flex:0 0 140px">
          <label>端口</label>
          <input
            type="number"
            data-testid="rest-port"
            value={s.restPort}
            onInput={(e) => patch({ restPort: Number((e.target as HTMLInputElement).value) || 27123 })}
          />
        </div>
        <div class="field">
          <label>API Key</label>
          <input
            type="password"
            data-testid="rest-api-key"
            value={s.restApiKey}
            placeholder="Local REST API 插件设置中的 API Key"
            autocomplete="off"
            onInput={(e) => patch({ restApiKey: (e.target as HTMLInputElement).value })}
          />
        </div>
      </div>
      <button class="btn ghost" data-testid="btn-test" onClick={onTestConnection} disabled={test.phase === 'testing'}>
        {test.phase === 'testing' ? '测试中…' : '测试连接'}
      </button>
      {test.phase === 'ok' && <div class="test-result ok">✓ {test.message}</div>}
      {test.phase === 'fail' && (
        <div>
          <div class="test-result err">✗ {test.message}</div>
          {test.kind === 'unreachable' && (
            <div class="guide">
              <b>需要先安装并启用 Obsidian 的 Local REST API 插件：</b>
              <ol>
                <li>打开 Obsidian → 设置 → 第三方插件，关闭安全模式（如尚未关闭）</li>
                <li>在社区插件市场搜索 “Local REST API” 并安装、启用（
                  <a href={REST_PLUGIN_MARKET} target="_blank" rel="noreferrer">市场页面</a> ·{' '}
                  <a href={REST_PLUGIN_GITHUB} target="_blank" rel="noreferrer">GitHub</a>）
                </li>
                <li>进入该插件设置，确认端口为 {s.restPort || 27123}，复制 API Key 填到上方输入框</li>
                <li>保持 Obsidian 打开（插件随 Obsidian 运行）</li>
              </ol>
              <div class="polling">正在自动检测连接，装好后本页会自动提示恢复…</div>
            </div>
          )}
        </div>
      )}
    </>
  );
}
