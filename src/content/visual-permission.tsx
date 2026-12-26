import { render } from 'preact';
import { Logo } from '../shared/ui/Icon';
import tokens from '../shared/design/tokens.css?raw';
import base from '../shared/design/base.css?raw';
import components from '../shared/design/components.css?raw';
import bar from './visual-permission.css?raw';

const declined = new WeakMap<AbortSignal, Set<string>>();
let current: HTMLElement | undefined;

export function permissionHost() {
  return current;
}

/** 独立于浮窗的单次许可。拒绝、超时、停止后本轮不再重复询问同类操作。 */
export async function withScrollPermission<T>(
  signal: AbortSignal,
  message: string,
  run: (signal: AbortSignal, progress: (message: string) => void) => Promise<T>,
  action = 'page',
): Promise<T> {
  signal.throwIfAborted();
  if (current) throw new Error('正在等待其他操作，请稍后再试');
  if (document.hidden) throw new Error('请先切回原标签页');
  const refused = declined.get(signal) ?? new Set<string>();
  if (refused.has(action)) throw new Error('本轮未获授权，请勿再次请求');
  declined.set(signal, refused);
  const host = document.createElement('div');
  host.id = '__pagesquire_visual_permission__';
  // 授权控件不向宿主页脚本开放，授权只接受浏览器产生的可信点击。
  const shadow = host.attachShadow({ mode: 'closed' });
  const style = document.createElement('style');
  style.textContent = ':host { all: initial !important; }' + tokens + base + components + bar;
  const root = document.createElement('div');
  shadow.append(style, root);
  current = host;
  const controller = new AbortController();
  const stop = (reason: string) => {
    refused.add(action);
    controller.abort(new Error(reason));
  };
  const cancel = () => controller.abort(signal.reason);
  const hide = () => { if (document.hidden) stop('已切换标签页，操作停止'); };
  let timer = window.setTimeout(() => stop('等待授权超时，本轮已取消'), 45_000);
  const url = location.href;
  let grant: (() => void) | undefined;
  const ready = new Promise<void>((resolve, reject) => {
    grant = resolve;
    controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
  });
  function show(text: string) {
    render(
      <section aria-label="书童操作许可" onMouseDown={e => e.preventDefault()}
        onKeyDown={e => {
          e.stopPropagation();
          if (e.isTrusted && !e.isComposing && e.key === 'Escape') stop('操作已取消');
        }}>
        <strong><Logo size={20} />书童</strong>
        <span role="status">{text}</span>
        <div class="actions">
          <button type="button" class="secondary" onClick={e => {
            if (e.isTrusted) stop(grant ? '用户已拒绝，本轮不再请求' : '用户已停止操作');
          }}>{grant ? '拒绝' : '停止'}</button>
          {grant && <button type="button" class="primary" onClick={e => {
            if (!e.isTrusted || !host.isConnected || document.hidden || host.hasAttribute('data-capture')) return;
            if (url !== location.href) return stop('网页已变化，请重新提问');
            grant?.();
            grant = undefined;
          }}>允许一次</button>}
        </div>
      </section>, root,
    );
  }
  try {
    signal.addEventListener('abort', cancel, { once: true });
    document.addEventListener('visibilitychange', hide);
    show(message);
    document.documentElement.append(host);
    await ready;
    controller.signal.throwIfAborted();
    clearTimeout(timer);
    timer = window.setTimeout(() => stop('操作超时，已停止'), 30_000);
    const result = await run(controller.signal, show);
    controller.signal.throwIfAborted();
    return result;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
    document.removeEventListener('visibilitychange', hide);
    host.remove();
    current = undefined;
  }
}
