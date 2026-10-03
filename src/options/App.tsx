// 设置页（M1）：LLM / Local REST / 笔记与打标 / 会话与浮窗
import { useEffect, useState } from 'preact/hooks';
import type { Settings } from '../shared/types';
import { DEFAULT_SETTINGS, REST_POLL_INTERVAL } from '../shared/constants';
import { getSettings, setSettings } from '../shared/storage';
import { probeRest, restConnFromSettings } from '../lib/localRest';
import { llmOrigin } from '../lib/origin';
import './styles.css';

type TestState =
  | { phase: 'idle' }
  | { phase: 'testing' }
  | { phase: 'ok'; message: string }
  | { phase: 'fail'; kind: 'unreachable' | 'unauthorized' | 'error'; message: string };

type SaveState = { phase: 'idle' | 'saving' } | { phase: 'ok'; message: string } | { phase: 'fail'; message: string };

const REST_PLUGIN_MARKET = 'https://obsidian.md/plugins?search=local%20rest%20api';
const REST_PLUGIN_GITHUB = 'https://github.com/coddingtonbear/obsidian-local-rest-api';

export function App() {
  const [s, setS] = useState<Settings | null>(null);
  const [test, setTest] = useState<TestState>({ phase: 'idle' });
  const [save, setSave] = useState<SaveState>({ phase: 'idle' });

  useEffect(() => {
    getSettings().then(setS);
  }, []);

  // Local REST 不可达时持续轮询，装好后自动转为可用
  useEffect(() => {
    if (test.phase !== 'fail' || test.kind !== 'unreachable') return;
    const cur = s;
    if (!cur) return;
    const timer = setInterval(async () => {
      const r = await probeRest(restConnFromSettings(cur));
      if (r.ok) setTest({ phase: 'ok', message: 'Local REST API 已恢复连接' });
    }, REST_POLL_INTERVAL);
    return () => clearInterval(timer);
  }, [test, s]);

  if (!s) return <div class="page"><p class="sub">加载设置中…</p></div>;

  const patch = (p: Partial<Settings>) => {
    if (s) setS({ ...s, ...p });
  };

  async function onTestConnection() {
    if (!s || test.phase === 'testing') return;
    setTest({ phase: 'testing' });
    const conn = { baseUrl: `http://127.0.0.1:${s.restPort || 27123}`, apiKey: s.restApiKey };
    const r = await probeRest(conn);
    if (r.ok) setTest({ phase: 'ok', message: '连接成功：Local REST API 工作正常' });
    else setTest({ phase: 'fail', kind: r.kind, message: r.message });
  }

  // LLM 连接测试：测试当前填写项能否真实完成一次对话（会先用当前输入，不必先保存）
  const [llmTest, setLlmTest] = useState<
    { phase: 'idle' | 'testing' } | { phase: 'ok' | 'fail'; message: string }
  >({ phase: 'idle' });

  async function onTestLlm() {
    if (!s || llmTest.phase === 'testing') return;
    setLlmTest({ phase: 'testing' });
    const r = (await chrome.runtime.sendMessage({ type: 'llm.test', settings: s })) as {
      ok: boolean;
      message: string;
    };
    setLlmTest({ phase: r?.ok ? 'ok' : 'fail', message: r?.message ?? '测试失败' });
  }

  async function onSave() {
    if (!s || save.phase === 'saving') return;
    setSave({ phase: 'saving' });
    try {
      let warn: string | null = null;
      // LLM 域名可变：以 optional host permission 动态申请（被拒不阻断其余设置保存）
      const origin = llmOrigin(s.llmBaseUrl);
      if (s.llmBaseUrl.trim() && !origin) {
        warn = `Base URL「${s.llmBaseUrl}」不是合法的 http(s) 地址，AI 功能将不可用`;
      } else if (origin && origin !== 'http://127.0.0.1') {
        const granted = await chrome.permissions.request({ origins: [origin + '/*'] });
        if (!granted) warn = `未授予访问 LLM 服务（${origin}）的权限，AI 功能将不可用，其余设置已保存`;
      }
      await setSettings(s);
      setSave(
        warn
          ? { phase: 'fail', message: `已保存，但注意：${warn}` }
          : { phase: 'ok', message: '设置已保存' },
      );
    } catch (e) {
      setSave({ phase: 'fail', message: `保存失败：${errMsg(e)}` });
    }
  }

  return (
    <div class="page">
      <h1>
        <img src="/icons/icon48.png" alt="" />
        书童 PageSquire · 设置
      </h1>
      <p class="sub">网页 AI 问答 · B站字幕转笔记 · 一键存入 Obsidian</p>

      <section class="card">
        <h2><span class="no">1</span> AI 模型（LLM）</h2>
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
          <div class="desc">仅保存在本机浏览器扩展存储中，不会上传到任何第三方。</div>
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
      </section>

      <section class="card">
        <h2><span class="no">2</span> Obsidian · Local REST API</h2>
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
                <div class="polling">⏳ 正在自动检测连接，装好后本页会自动提示恢复…</div>
              </div>
            )}
          </div>
        )}
      </section>

      <section class="card">
        <h2><span class="no">3</span> 笔记与打标</h2>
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
            data-testid="preview-before-write" checked={s.previewBeforeWrite}
            onChange={(e) => patch({ previewBeforeWrite: (e.target as HTMLInputElement).checked })}
          />
          转笔记写入前预览确认（转写完成后停在「待确认」，在任务台预览/修改后再写入；关闭则直接写入 Obsidian）
        </label>
        <label class="checkline">
          <input
            type="checkbox"
            data-testid="archive-raw" checked={s.archiveRawSubtitle}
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
      </section>

      <section class="card">
        <h2><span class="no">4</span> 会话与浮窗</h2>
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
        <label class="checkline">
          <input
            type="checkbox"
            data-testid="auto-expand" checked={s.autoExpand}
            onChange={(e) => patch({ autoExpand: (e.target as HTMLInputElement).checked })}
          />
          浮窗自动展开（切换页面后自动重新呼出）
        </label>
      </section>

      <div class="actions">
        <button class="btn" data-testid="btn-save" onClick={onSave} disabled={save.phase === 'saving'}>
          {save.phase === 'saving' ? '保存中…' : '保存设置'}
        </button>
        <div class={`status ${save.phase === 'ok' ? 'ok' : save.phase === 'fail' ? 'err' : ''}`}>
          {save.phase === 'ok' && `✓ ${save.message}`}
          {save.phase === 'fail' && `✗ ${save.message}`}
        </div>
      </div>
    </div>
  );
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
