import { useEffect, useRef, useState } from 'preact/hooks';
import { visionKey, type VisionState } from '../lib/vision-capability';
import type { Settings } from '../shared/types';

const labels = {
  unknown: '未检测',
  supported: '支持',
  unsupported: '不支持',
  uncertain: '暂未确认，可重新测试',
  checking: '检测中…',
};

export function VisionStatus({ settings }: { settings: Settings }) {
  const [status, setStatus] = useState<keyof typeof labels>('unknown');
  const { llmBaseUrl, llmModel, llmProtocol, llmApiKey } = settings;
  const ready = !!(llmBaseUrl && llmModel && llmApiKey);
  useEffect(() => {
    setStatus('unknown');
    if (!ready) return;
    let closed = false, key = '', timer = 0;
    function update(value?: { state: VisionState; at: number; checking?: boolean }) {
      window.clearTimeout(timer);
      const remaining = value?.checking ? value.at + 30_000 - Date.now() : 0;
      if (remaining > 0) {
        setStatus('checking');
        timer = window.setTimeout(() => setStatus('uncertain'), remaining);
      } else setStatus(value?.checking ? 'uncertain' : value?.state ?? 'unknown');
    }
    function changed(changes: Record<string, chrome.storage.StorageChange>, area: string) {
      if (area === 'local' && changes[key]) update(changes[key].newValue as Parameters<typeof update>[0]);
    }
    void visionKey(settings).then(async id => {
      if (closed) return;
      key = id;
      chrome.storage.onChanged.addListener(changed);
      const data = await chrome.storage.local.get(key);
      if (!closed) update(data[key] as Parameters<typeof update>[0]);
    }).catch(() => { if (!closed) setStatus('uncertain'); });
    return () => {
      closed = true;
      window.clearTimeout(timer);
      chrome.storage.onChanged.removeListener(changed);
    };
  }, [llmBaseUrl, llmModel, llmProtocol, llmApiKey]);
  return ready ? <span class="visual-note" role="status" data-testid="vision-status">图片识别 · {labels[status]}</span> : null;
}

export function VisionHint() {
  return <p class="visual-note">连接测试成功后会额外发送一张本机生成的随机数字图给模型，可能产生费用。再次测试连接可重新检测图片识别能力，不影响文字问答。</p>;
}

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  return bytes < 1024 ** 2 ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
}

export function VisualCache() {
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [bytes, setBytes] = useState<number>();
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  async function request(type: 'visual.stats' | 'visual.clear') {
    setBusy(true);
    setNotice(type === 'visual.stats' ? '正在读取…' : '正在清除…');
    setError('');
    try {
      const result = await chrome.runtime.sendMessage({ type });
      if (!result?.ok || !Number.isFinite(result.bytes)) throw Error(result?.error || '未收到缓存信息');
      setBytes(result.bytes);
      setNotice(type === 'visual.clear' ? '已清除图片缓存' : '');
    } catch (e) {
      setNotice('');
      setError(`${type === 'visual.stats' ? '读取' : '清除'}失败，请重试。${e instanceof Error ? e.message : ''}`);
    } finally { setBusy(false); }
  }
  useEffect(() => { void request('visual.stats'); }, []);
  return (
    <div class="spaced-field" data-testid="visual-cache">
      <b>本机图片缓存</b>
      <p class="visual-note">最多 200 MiB，30 天未使用的图片会自动清理。</p>
      <div class="test-line">
        <span role="status">{bytes !== undefined && `已用 ${formatBytes(bytes)} `}{notice}</span>
        <button type="button" class="text-button" disabled={busy} onClick={() => void request('visual.stats')}>刷新</button>
        <button type="button" class="secondary" disabled={busy || bytes === 0} onClick={() => dialog.current?.showModal()}>清除图片缓存</button>
      </div>
      {error && <p role="alert" class="shortcut-error">{error}</p>}
      <dialog class="confirm-box" ref={dialog} aria-labelledby="visual-clear-title">
        <h2 id="visual-clear-title">清除本机图片缓存？</h2>
        <p>所有会话的缓存图片都将删除，无法恢复。文字对话会保留，后续提问可能需要重新添加图片。</p>
        <div>
          <button type="button" class="secondary" autoFocus onClick={() => dialog.current?.close()}>取消</button>
          <button type="button" class="btn-danger" onClick={() => {
            dialog.current?.close();
            void request('visual.clear');
          }}>确认清除</button>
        </div>
      </dialog>
    </div>
  );
}
