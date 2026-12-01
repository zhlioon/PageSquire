// 浮窗 Shadow DOM 内样式（隔离，不污染页面）。
// A3 迁移（2026-11）：视觉基准 = design-demos/2026-10-29/a2.css（视觉基础）+ a3.css（增量），
// 仅迁移产品类（.panel 布局/.messages/.question/.answer/.composer*/.layer*/.history*/
// .reference*/.transcript*/.note*/.empty/.toast/.task-card 等）；宿主演示样式（.host*/.demo-*/
// .playback-demo）不迁移。
// 结构：:host reset（all:initial 必须先于 token，否则自定义属性被清）→ 共享层三份 CSS
// （tokens/base/components，主 agent 维护）→ 浮窗专属布局。颜色一律引用 --ps-* token。
import tokensCss from '../shared/design/tokens.css?raw';
import baseCss from '../shared/design/base.css?raw';
import componentsCss from '../shared/design/components.css?raw';

const SHELL_CSS = `
/* ===== 宿主与面板骨架 ===== */
/* 注意：all:initial 只允许出现在 FLOAT_CSS 头部的独立 :host 块（先于 tokens.css），
 * 此处不得再写 all:initial——它出现在 token 之后会把 --ps-* 自定义属性一并清空 */
:host {
  position: fixed;
  z-index: 2147483647;
  font-family: var(--ps-font);
  font-size: var(--ps-font-body);
  line-height: var(--ps-line-height-body);
  color: var(--ps-text-primary);
}
:host([data-hidden]) { display: none; }

.panel {
  position: relative;
  width: min(430px, calc(100vw - 16px)); /* JS inline style 按记忆宽度覆盖；此处兜底窄视口不溢出 */
  height: calc(100vh - 80px);
  min-height: 320px;
  background: var(--ps-surface-panel);
  border: 1px solid var(--ps-border-default);
  border-radius: var(--ps-radius-panel);
  box-shadow: var(--ps-shadow-panel);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

/* U1：面板左缘拖拽调宽手柄 */
.resize-handle {
  position: absolute;
  left: 0; top: 0; bottom: 0;
  width: 7px;
  cursor: ew-resize;
  z-index: 8;
  background: transparent;
  touch-action: none;
}
.resize-handle:hover { background: color-mix(in srgb, var(--ps-action-primary) 14%, transparent); }

/* ===== 顶栏（A3：会话标题 + 新对话 + 更多 + 收起） ===== */
.conversation-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 54px;
  flex: none;
  padding: 0 12px 0 20px;
  border-bottom: 1px solid var(--ps-border-default);
  /* U5：按住顶栏空白区可拖动面板 */
  cursor: move;
  user-select: none;
  -webkit-user-select: none;
  touch-action: none;
}
.session-name {
  min-width: 0;
  flex: 1;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 2px;
  max-width: 245px;
  text-align: left;
  font-size: var(--ps-font-body);
  font-weight: 500;
  color: var(--ps-text-primary);
  min-height: 34px;
  border-radius: 6px;
}
.session-name:hover { background: var(--ps-surface-inset); }
.session-name .session-title {
  max-width: 185px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.session-name svg { width: 12px; height: 12px; color: var(--ps-text-secondary); }
.header-actions { margin-left: auto; display: flex; align-items: center; gap: 2px; }

/* 更多按钮待处理状态点（替代旧任务 Tab 徽标） */
.more-button { position: relative; }
.more-button.has-pending::after {
  content: "";
  position: absolute;
  right: 5px;
  top: 5px;
  width: 5px;
  height: 5px;
  background: var(--ps-action-primary);
  border-radius: 50%;
  box-shadow: 0 0 0 2px var(--ps-surface-panel);
}

/* 更多菜单（笔记与任务 / 整理本次对话 / 设置） */
.more-menu {
  position: absolute;
  right: 46px;
  top: 46px;
  z-index: 12;
  width: 192px;
  background: var(--ps-surface-panel);
  border: 1px solid var(--ps-border-default);
  box-shadow: var(--ps-shadow-pop);
  border-radius: 10px;
  padding: 5px;
}
.more-menu [role='menuitem'] {
  width: 100%;
  height: 40px;
  border-radius: 6px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 12px;
  text-align: left;
  font-size: var(--ps-font-label);
}
.more-menu [role='menuitem']:hover { background: var(--ps-surface-inset); }
.more-menu [role='menuitem']:focus-visible {
  outline: 2px solid var(--ps-focus-ring);
  outline-offset: -2px;
  background: var(--ps-surface-inset);
}
.menu-count { color: var(--ps-text-secondary); font-size: var(--ps-font-caption); }

/* ===== 工作区与消息区 ===== */
.workspace {
  position: relative;
  display: flex;
  flex: 1;
  min-height: 0;
  flex-direction: column;
}
/* 消息区定位包装——回底悬浮钮的定位基准（absolute 相对它，不随内容滚动） */
.msg-wrap { position: relative; flex: 1; min-height: 0; display: flex; flex-direction: column; }
.messages {
  overflow: auto;
  overscroll-behavior: contain;
  padding: 24px 22px 10px;
  flex: 1;
  display: flex;
  flex-direction: column;
  /* 不设 scroll-behavior:smooth——平滑滚动中断（如收起卸载）会产生 scrollTop=0 的
     终末 scroll 事件，覆写 U5b 阅读位置记忆（验收 D1）；程序滚动的即时性也是
     H1 豁免机制的前提 */
  scrollbar-width: thin;
  scrollbar-color: var(--ps-border-default) transparent;
  touch-action: pan-y;
}

/* 用户消息（A3 question 气泡 + hover 操作） */
.question-wrap {
  margin-bottom: 19px;
  display: flex;
  align-items: flex-end;
  flex-direction: column;
  gap: 3px;
}
.question {
  margin: 0;
  max-width: 90%;
  background: var(--ps-surface-inset);
  padding: 12px 15px;
  border: 1px solid var(--ps-border-default);
  border-radius: 11px;
  font-size: var(--ps-font-body);
  line-height: 1.8;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: var(--ps-text-primary);
}
/* 提问时的页面邮戳（产品已有信息，A3 未画出——保留为问题上方的小字说明） */
.question-stamp {
  font-size: var(--ps-font-caption);
  color: var(--ps-text-secondary);
  max-width: 90%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding-right: 2px;
}
.user-message-actions { display: flex; gap: 5px; padding-right: 2px; }
.user-message-actions button {
  display: grid;
  place-items: center;
  width: 32px;
  height: 32px;
  border-radius: 5px;
  color: var(--ps-icon-muted);
}
.user-message-actions button:hover { background: var(--ps-surface-inset); color: var(--ps-text-primary); }
.user-message-actions button:disabled { cursor: not-allowed; opacity: 0.45; }
.user-message-actions svg { width: 13px; height: 13px; }
.question-wrap:has(.edit-message) { align-items: stretch; }

/* 原位编辑框（textarea + 取消 / 保存并重新生成） */
.edit-message {
  padding: 12px;
  border: 1px solid color-mix(in srgb, var(--ps-action-primary) 35%, var(--ps-surface-panel));
  border-radius: 10px;
  background: var(--ps-surface-panel);
}
.edit-message textarea {
  display: block;
  width: 100%;
  min-height: 90px;
  border: 0;
  resize: vertical;
  outline: 0;
  font-family: var(--ps-font);
  font-size: var(--ps-font-body);
  line-height: 1.8;
  color: var(--ps-text-primary);
  background: transparent;
}
.edit-message > div { display: flex; justify-content: flex-end; gap: 8px; margin-top: 9px; }
.edit-message .primary, .edit-message .secondary { font-size: var(--ps-font-caption); min-height: 32px; padding: 0 11px; }

/* AI 回复（A3 answer 文档排版） */
.answer { position: relative; margin: 0 0 18px; }
.answer-head {
  display: flex;
  align-items: center;
  gap: 7px;
  color: var(--ps-text-secondary);
  font-size: var(--ps-font-caption);
  margin: 0 0 12px;
}
.answer-head .answer-dot { width: 4px; height: 4px; background: var(--ps-action-primary); border-radius: 50%; flex: none; }
.generating { color: var(--ps-action-text); font-size: var(--ps-font-caption); display: flex; align-items: center; gap: 6px; }
.breathing { width: 5px; height: 5px; border-radius: 50%; background: var(--ps-action-primary); animation: ps-breathe 1s ease-in-out infinite; }
.stream-cursor::after {
  content: "";
  display: inline-block;
  width: 3px;
  height: 14px;
  background: var(--ps-action-primary);
  margin-left: 4px;
  vertical-align: -1px;
  animation: ps-breathe 1s infinite;
}
.answer-content {
  font-size: var(--ps-font-body-lg);
  line-height: 1.85;
  color: var(--ps-text-primary);
  overflow-wrap: anywhere;
}
.answer-content p { margin: 0 0 15px; white-space: pre-wrap; }
.answer-content > :last-child { margin-bottom: 0; }
.answer-content strong { font-weight: 600; }
.answer-content h1, .answer-content h2 { font-size: var(--ps-font-section); font-weight: 500; line-height: 1.65; margin: 18px 0 12px; }
.answer-content h3, .answer-content h4 { font-size: var(--ps-font-body-lg); font-weight: 600; margin: 18px 0 10px; }
.answer-content ul, .answer-content ol { margin: 0 0 15px; padding-left: 19px; }
.answer-content li { margin-bottom: 7px; }
.answer-content pre {
  background: var(--ps-surface-inset);
  border: 1px solid var(--ps-border-default);
  border-radius: 9px;
  padding: 10px 12px;
  overflow-x: auto;
  margin: 0 0 15px;
  font-size: 12.5px;
  line-height: 1.6;
}
.answer-content code { background: var(--ps-surface-inset); border-radius: 4px; padding: 1px 5px; font-size: 12.5px; }
.answer-content pre code { background: none; padding: 0; }
.answer-content blockquote {
  border-left: 2px solid color-mix(in srgb, var(--ps-action-primary) 40%, transparent);
  padding-left: 13px;
  color: var(--ps-text-secondary);
  margin: 0 0 15px;
}
.answer-content a { color: var(--ps-action-text); }
.answer-content hr { border: none; border-top: 1px solid var(--ps-border-default); margin: 14px 0; }
.answer-content table { border-collapse: collapse; margin: 0 0 15px; width: 100%; font-size: 12.5px; }
.answer-content th, .answer-content td { border: 1px solid var(--ps-border-default); padding: 4px 8px; text-align: left; }
.answer-content th { background: var(--ps-surface-inset); font-weight: 600; }

/* 失败回复：就地错误说明（视觉错误气泡，A3 化） */
.answer-error {
  font-size: var(--ps-font-label);
  line-height: 1.7;
  color: var(--ps-status-error-text);
  background: var(--ps-status-error-surface);
  border: 1px solid color-mix(in srgb, var(--ps-status-error-strong) 30%, transparent);
  border-radius: 9px;
  padding: 10px 12px;
  margin: 0 0 12px;
  overflow-wrap: anywhere;
}

/* 来源 citation 徽标（覆盖共享层带边框版：A3 为无边框文字徽标） */
.citation {
  margin-top: 0;
  padding: 3px 0;
  border: 0;
  background: none;
  color: var(--ps-action-text);
  gap: 5px;
}
.citation svg { width: 13px; height: 13px; }
.citation:hover { background: var(--ps-surface-inset); border-radius: 5px; }

/* 本轮联网资料与会话中原有的页面引用分别呈现。 */
.answer-web-sources {
  margin-top: 10px;
  color: var(--ps-text-secondary);
  font-size: var(--ps-font-caption);
  line-height: 1.7;
}
.answer-web-sources summary {
  cursor: pointer;
  width: fit-content;
  color: var(--ps-action-text);
  border-radius: var(--ps-radius-citation);
}
.answer-web-sources summary:focus-visible { outline: 3px solid var(--ps-focus-ring-soft); outline-offset: 3px; }
.answer-web-sources ul { margin: 6px 0 0; padding-left: 18px; }
.answer-web-sources li { margin: 3px 0; overflow-wrap: anywhere; }
.answer-web-sources a { color: var(--ps-action-text); }

.answer-actions { display: flex; align-items: center; gap: 18px; margin-top: 12px; flex-wrap: wrap; }
.answer-actions button {
  font-size: var(--ps-font-caption);
  color: var(--ps-text-secondary);
  border-radius: 6px;
  padding: 5px 7px;
  display: flex;
  align-items: center;
  gap: 5px;
}
.answer-actions button:hover { background: var(--ps-surface-inset); color: var(--ps-text-primary); }
.answer-actions svg { width: 14px; height: 14px; }
.answer-actions .answer-meta { margin-left: auto; color: var(--ps-text-secondary); font-size: var(--ps-font-caption); }
.answer-actions .saved { font-size: var(--ps-font-caption); color: var(--ps-status-success-strong); }
.answer-actions .savebtn {
  font-size: var(--ps-font-caption);
  color: var(--ps-action-text);
  border: 1px solid color-mix(in srgb, var(--ps-action-primary) 35%, var(--ps-surface-panel));
  background: var(--ps-surface-panel);
  border-radius: 999px;
  padding: 2px 10px;
}
.answer-actions .savebtn:hover { background: var(--ps-action-soft); }

/* 回复不完整徽标（已停止/已截断）：非错误样式 */
.incomplete-badge {
  font-size: var(--ps-font-caption);
  border-radius: 5px;
  padding: 3px 8px;
  width: fit-content;
  margin-top: 8px;
  color: var(--ps-status-warning-text);
  background: var(--ps-status-warning-surface);
}
.incomplete-badge.truncated { color: var(--ps-action-text); background: var(--ps-action-soft); }

/* 任务卡容器（对话流内按锚点成组） */
.task-cards { display: flex; flex-direction: column; gap: 12px; align-self: stretch; }
.task-cards .task-card { margin-bottom: 0; }
/* 任务卡「轨迹 ▾」与审计轨迹（A3 卡内展开区） */
.tc-toggle {
  font-size: var(--ps-font-caption);
  color: var(--ps-text-secondary);
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 0;
  position: relative;
  z-index: 2;
  border-radius: 4px;
}
.tc-toggle:hover { color: var(--ps-action-text); }
.tc-toggle .chev { transition: transform 0.15s; font-size: 10px; }
.tc-toggle.open .chev { transform: rotate(180deg); }
.tc-audit {
  border-left: 2px solid var(--ps-border-default);
  margin: 8px 0 0 4px;
  padding: 2px 0 2px 10px;
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.step { font-size: var(--ps-font-caption); color: var(--ps-text-primary); line-height: 1.5; position: relative; }
.step .st { color: var(--ps-text-secondary); font-size: 11px; margin-right: 6px; font-variant-numeric: tabular-nums; }
.step b { font-weight: 600; }

/* 回底按钮（H2：未钉底且远离底部时出现） */
.jump-bottom {
  position: absolute;
  right: 23px;
  bottom: 12px;
  border: 1px solid var(--ps-border-default);
  border-radius: var(--ps-radius-pill);
  background: var(--ps-surface-panel);
  box-shadow: var(--ps-shadow-panel);
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 6px 10px;
  font-size: var(--ps-font-caption);
  color: var(--ps-action-text);
  z-index: 2;
}
.jump-bottom svg { width: 12px; height: 12px; }

/* ===== 空态（A3：Logo + 想问什么，直接说。+ 继续最近会话） ===== */
.empty { padding: 42px 6px; text-align: left; }
.empty-logo { width: 28px; height: 28px; margin: 0 0 22px; }
.empty h2 { font-size: 20px; font-weight: 500; margin: 0 0 9px; color: var(--ps-text-primary); }
.empty p { font-size: var(--ps-font-label); color: var(--ps-text-secondary); margin: 0 0 24px; line-height: 1.8; }
.recent-label { font-size: var(--ps-font-caption); color: var(--ps-text-secondary); letter-spacing: 1px; margin: 0 0 9px; }
.continue-chips { display: flex; flex-direction: column; gap: 8px; }
.continue-chip {
  border: 1px solid var(--ps-border-default);
  background: var(--ps-surface-panel);
  border-radius: 8px;
  padding: 10px 11px;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  text-align: left;
  font: inherit;
}
.continue-chip:hover { background: var(--ps-surface-inset); }
.continue-chip .t {
  font-size: var(--ps-font-label);
  color: var(--ps-text-primary);
  max-width: 100%;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.continue-chip .d { font-size: var(--ps-font-caption); color: var(--ps-text-secondary); }
.continue-more {
  font-size: var(--ps-font-caption);
  color: var(--ps-action-text);
  align-self: flex-start;
  padding: 2px 2px 0;
}
.continue-more:hover { text-decoration: underline; }

/* ===== 输入区（A3 composer：上沿拖拽条 + composer-box） ===== */
.composer-wrap {
  position: relative;
  flex-shrink: 0;
  padding: 16px 16px 16px;
  background: var(--ps-surface-panel);
}
.composer-wrap .composer-box textarea {
  height: var(--composer-height, 32px);
  min-height: 32px;
  max-height: none;
  overflow-y: auto;
  overscroll-behavior: contain;
  resize: none;
}
.composer-resize {
  height: 14px;
  position: absolute;
  top: 0;
  left: 14px;
  right: 14px;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: ns-resize;
  touch-action: none;
  border-radius: 4px;
  z-index: 1;
}
.composer-resize span {
  width: 28px;
  height: 3px;
  border-radius: 3px;
  background: var(--ps-border-strong);
  transition: width 0.12s, background 0.12s;
}
.composer-resize:hover span, .composer-resize:focus-visible span { width: 40px; background: var(--ps-action-primary); }
.composer-resize:focus-visible { outline: 2px solid var(--ps-focus-ring); outline-offset: -1px; }
.composer-resize.resizing span { width: 40px; background: var(--ps-action-primary); }
.panel.resizing-composer, .panel.resizing-composer * { cursor: ns-resize !important; user-select: none !important; }

.composer-box {
  border: 1px solid var(--ps-border-warm);
  border-radius: var(--ps-radius-input);
  background: var(--ps-surface-panel);
  padding: 12px 12px 9px;
}
.composer-box:focus-within {
  border-color: color-mix(in srgb, var(--ps-action-primary) 30%, var(--ps-surface-panel));
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--ps-action-primary) 6%, transparent);
}
.composer-box textarea {
  border: 0;
  outline: none !important;
  display: block;
  width: 100%;
  font-size: var(--ps-font-body);
  line-height: 1.7;
  padding: 0 2px;
  color: var(--ps-text-primary);
  background: transparent;
}
.composer-box textarea::placeholder { color: var(--ps-text-secondary); }
.composer-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding-top: 6px;
  gap: 8px;
  min-height: 34px;
}
.composer-tools { display: flex; align-items: center; gap: 2px; min-width: 0; }
.plusbtn {
  width: 30px;
  height: 30px;
  border-radius: 8px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--ps-icon-muted);
  flex: none;
}
.plusbtn:hover, .plusbtn.on { background: var(--ps-surface-inset); color: var(--ps-action-text); }
.source-trigger {
  display: flex;
  gap: 6px;
  align-items: center;
  min-width: 0;
  max-width: calc(100% - 40px);
  font-size: var(--ps-font-caption);
  color: var(--ps-text-secondary);
  padding: 4px 5px;
  border-radius: 6px;
  min-height: 30px;
}
.source-trigger:hover { background: var(--ps-surface-inset); color: var(--ps-text-primary); }
.source-trigger svg { width: 13px; height: 13px; }
.source-trigger svg:last-of-type { width: 10px; height: 10px; }
.source-trigger span { white-space: nowrap; text-overflow: ellipsis; overflow: hidden; }
.composer-status { font-size: var(--ps-font-caption); color: var(--ps-text-secondary); white-space: nowrap; margin-right: 2px; }
.send {
  width: 32px;
  height: 32px;
  border-radius: 9px;
  background: var(--ps-action-primary);
  color: var(--ps-action-on);
  display: flex;
  align-items: center;
  justify-content: center;
  flex: none;
}
.send:hover:not(:disabled) { background: var(--ps-action-hover); }
.send:disabled { opacity: 0.35; }
.send svg { width: 17px; height: 17px; }

/* ＋ 弹出层（快捷指令 / 自定义指令管理 / 引用管理）与自定义指令表单 */
.plus-pop { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 10px; }
.chip {
  border: 1px solid var(--ps-border-default);
  background: var(--ps-surface-panel);
  color: var(--ps-text-secondary);
  border-radius: var(--ps-radius-pill);
  padding: 6px 12px;
  font-size: var(--ps-font-caption);
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.chip:hover { border-color: color-mix(in srgb, var(--ps-action-primary) 40%, var(--ps-surface-panel)); color: var(--ps-action-text); }
.chip:disabled { cursor: not-allowed; opacity: 0.45; }
.chip.add { color: var(--ps-action-text); }
.chip.custom:hover .x { display: inline-flex; }
.chip .x { display: none; color: var(--ps-text-secondary); margin-left: 4px; align-items: center; }
.chip .x:hover { color: var(--ps-status-error-strong); }
.cmd-form {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px;
  background: var(--ps-surface-inset);
  border: 1px solid var(--ps-border-default);
  border-radius: 10px;
  margin-bottom: 10px;
}
.cmd-form input, .cmd-form textarea {
  border: 1px solid var(--ps-border-warm);
  border-radius: 8px;
  padding: 6px 10px;
  font: inherit;
  font-size: var(--ps-font-label);
  outline: none;
  background: var(--ps-surface-panel);
  color: var(--ps-text-primary);
  width: 100%;
}
.cmd-form textarea { min-height: 54px; resize: vertical; }
.cmd-form .row { display: flex; gap: 8px; justify-content: flex-end; }

/* ===== layers（.layer 全屏覆盖：history / sources / transcript / pagefull / tasks / note） ===== */
.layer {
  position: absolute;
  inset: 0;
  z-index: 3;
  background: var(--ps-surface-panel);
  display: flex;
  flex-direction: column;
  overscroll-behavior: contain;
}
.layer-top {
  height: 54px;
  min-height: 54px;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 15px;
  border-bottom: 1px solid var(--ps-border-default);
  flex: none;
}
.layer-top h2 { font-size: 15px; font-weight: 500; margin: 0; }
.layer-detail { font-size: var(--ps-font-caption); margin-left: auto; color: var(--ps-text-secondary); white-space: nowrap; }
.layer-content {
  padding: 22px;
  overflow: auto;
  flex: 1;
  overscroll-behavior: contain;
  touch-action: pan-y;
  scrollbar-width: thin;
  scrollbar-color: var(--ps-border-default) transparent;
}
.layer-content h3 { font-size: var(--ps-font-label); font-weight: 600; margin: 24px 0 12px; }
.layer-content h3:first-child { margin-top: 0; }
.layer-caption { font-size: var(--ps-font-label); color: var(--ps-text-secondary); line-height: 1.8; margin: 0 0 18px; }
.layer-bottom {
  padding: 14px 18px;
  border-top: 1px solid var(--ps-border-default);
  display: flex;
  gap: 8px;
  align-items: center;
  background: var(--ps-surface-panel);
  flex: none;
}
.compact-state { padding: 20px 0; color: var(--ps-text-secondary); font-size: var(--ps-font-label); }
.spacer { flex: 1; }

/* history layer */
.history-item {
  display: flex;
  align-items: center;
  gap: 11px;
  width: 100%;
  padding: 15px 0;
  border-bottom: 1px solid var(--ps-border-default);
  text-align: left;
  cursor: pointer;
}
.history-item:hover { background: var(--ps-surface-inset); }
.history-item > svg { color: var(--ps-icon-muted); width: 16px; height: 16px; flex: none; }
.history-item .info { flex: 1; min-width: 0; }
.history-name { display: block; font-size: var(--ps-font-label); margin-bottom: 3px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.history-item.active .history-name { color: var(--ps-action-text); font-weight: 500; }
.history-preview { font-size: var(--ps-font-caption); color: var(--ps-text-secondary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.history-item .chev { width: 13px; height: 13px; color: var(--ps-icon-muted); flex: none; }
.history-del {
  width: 32px;
  height: 32px;
  border-radius: 5px;
  display: grid;
  place-items: center;
  color: var(--ps-icon-muted);
  flex: none;
}
.history-del:hover { background: var(--ps-status-error-surface); color: var(--ps-status-error-strong); }

/* sources layer */
.reference-item { padding: 20px 0; border-bottom: 1px solid var(--ps-border-default); }
.reference-item:first-of-type { padding-top: 6px; }
.reference-kind { font-size: var(--ps-font-caption); color: var(--ps-text-secondary); display: block; }
.reference-item h3 { font-size: var(--ps-font-body); line-height: 1.65; font-weight: 500; margin: 8px 0; word-break: break-word; }
.reference-item p { font-size: var(--ps-font-label); line-height: 1.85; color: var(--ps-text-secondary); margin: 8px 0; word-break: break-all; }
.reference-actions { display: flex; align-items: center; gap: 22px; flex-wrap: wrap; margin-top: 10px; }
.reference-open {
  font-size: var(--ps-font-label);
  min-height: 34px;
  display: inline-flex;
  gap: 8px;
  align-items: center;
  padding: 5px 0;
  color: var(--ps-action-text);
}
.reference-open:hover { background: var(--ps-surface-inset); border-radius: 6px; }
.reference-actions .reference-open.muted { color: var(--ps-text-secondary); }
.reference-open svg { width: 14px; height: 14px; }
.reference-pin {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: var(--ps-font-caption);
  color: var(--ps-text-secondary);
  border: 1px solid var(--ps-border-default);
  border-radius: var(--ps-radius-pill);
  padding: 3px 10px;
  min-height: 28px;
}
.reference-pin svg { width: 12px; height: 12px; }
.reference-pin:hover { border-color: color-mix(in srgb, var(--ps-action-primary) 40%, var(--ps-surface-panel)); color: var(--ps-action-text); }
.reference-pin.on {
  color: var(--ps-action-text);
  border-color: color-mix(in srgb, var(--ps-action-primary) 40%, var(--ps-surface-panel));
  background: var(--ps-action-soft);
}

/* pagefull / transcript */
.source-fulltext {
  white-space: pre-wrap;
  font-size: var(--ps-font-body);
  line-height: 1.9;
  margin-top: 24px;
  color: var(--ps-text-primary);
  overflow-wrap: anywhere;
}
.truncation-note { font-size: var(--ps-font-caption); color: var(--ps-status-warning-text); margin-top: 14px; }
.transcript-row {
  display: flex;
  gap: 13px;
  font-size: var(--ps-font-body);
  line-height: 1.85;
  padding: 14px 0;
  border-bottom: 1px solid var(--ps-border-default);
  color: var(--ps-text-primary);
}
.transcript-row time { font-size: var(--ps-font-caption); color: var(--ps-text-secondary); min-width: 38px; flex: none; font-variant-numeric: tabular-nums; }
.transcript-row span { overflow-wrap: anywhere; }
.sub-warn {
  font-size: var(--ps-font-label);
  color: var(--ps-status-warning-text);
  background: var(--ps-status-warning-surface);
  border-radius: 8px;
  padding: 8px 10px;
  margin: 0 0 14px;
  line-height: 1.6;
}
.sub-loading { color: var(--ps-text-secondary); padding: 20px 0; text-align: center; }
.inline-failure { font-size: var(--ps-font-label); color: var(--ps-status-error-text); margin-top: 12px; }

/* note layer（审阅画布/任务详情） */
/* E3：标题区与提示行独立块纵向堆叠（互不侵占；failed 态长文案整体换行不遮标题） */
.rev-head { display: flex; flex-direction: column; gap: 7px; margin: 0 0 14px; }
.rev-title { font-size: 19px; line-height: 1.6; margin: 0 0 14px; font-weight: 600; word-break: break-word; }
.rev-hint {
  font-size: var(--ps-font-caption);
  color: var(--ps-action-text);
  background: var(--ps-action-soft);
  border-radius: 8px;
  padding: 6px 10px;
  line-height: 1.55;
  word-break: break-word;
  white-space: normal;
  margin: 0 0 14px;
}
.rev-hint.err { color: var(--ps-status-error-text); background: var(--ps-status-error-surface); }
.rev-label {
  font-size: var(--ps-font-caption);
  color: var(--ps-text-secondary);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin: 16px 0 7px;
}
.prev-toggle {
  border: 1px solid var(--ps-border-default);
  background: var(--ps-surface-panel);
  color: var(--ps-action-text);
  border-radius: var(--ps-radius-pill);
  font-size: var(--ps-font-caption);
  padding: 1px 9px;
  flex: none;
}
.prev-toggle:hover { border-color: color-mix(in srgb, var(--ps-action-primary) 40%, var(--ps-surface-panel)); }
.prev-toggle:disabled { cursor: not-allowed; opacity: 0.45; }
.rev-body, .rev-tags, .rev-links {
  border: 1px solid var(--ps-border-warm);
  border-radius: 8px;
  padding: 10px 11px;
  font: inherit;
  font-size: var(--ps-font-body);
  background: var(--ps-surface-panel);
  color: var(--ps-text-primary);
  outline: none;
  width: 100%;
}
.rev-body { resize: vertical; min-height: 230px; line-height: 1.8; }
.rev-body:focus-visible, .rev-tags:focus-visible, .rev-links:focus-visible { outline: 2px solid var(--ps-focus-ring); outline-offset: 0; }
.rev-preview { max-height: 320px; overflow-y: auto; font-size: var(--ps-font-body); line-height: 1.85; }
.rev-warn {
  font-size: var(--ps-font-caption);
  color: var(--ps-status-warning-text);
  background: var(--ps-status-warning-surface);
  border-radius: 8px;
  padding: 6px 10px;
  margin: 12px 0 0;
  line-height: 1.6;
}
.rev-actions { display: flex; gap: 8px; padding-top: 14px; align-items: center; flex-wrap: wrap; }
.rev-partial {
  border: 1px solid var(--ps-border-default);
  border-radius: 10px;
  background: var(--ps-surface-panel);
  padding: 6px 10px;
  font-size: var(--ps-font-label);
  margin: 0 0 12px;
}
.rev-partial summary { cursor: pointer; color: var(--ps-text-secondary); font-size: var(--ps-font-caption); user-select: none; }
.rev-partial .rev-preview { margin-top: 6px; max-height: 220px; }
.task-detail-state { font-size: var(--ps-font-body); line-height: 1.85; color: var(--ps-text-secondary); margin: 0 0 18px; }
.note-document {
  font-size: var(--ps-font-body);
  line-height: 1.9;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  border-bottom: 1px solid var(--ps-border-default);
  padding-bottom: 22px;
}
.note-meta { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 18px; }
.backlink { color: var(--ps-action-text); border-bottom: 1px solid color-mix(in srgb, var(--ps-action-primary) 40%, transparent); font-size: var(--ps-font-caption); }
.state-card { padding: 17px; border: 1px solid var(--ps-border-default); border-radius: 11px; background: var(--ps-surface-inset); margin-bottom: 16px; }
.state-card h3 { margin: 5px 0 9px; font-size: 15px; }
.state-card p { font-size: var(--ps-font-caption); color: var(--ps-text-secondary); margin: 0 0 12px; word-break: break-all; }
.state-card.success { border-color: color-mix(in srgb, var(--ps-status-success-strong) 35%, transparent); background: var(--ps-status-success-surface); }
.status-icon {
  width: 30px;
  height: 30px;
  border-radius: 50%;
  background: var(--ps-surface-panel);
  display: grid;
  place-items: center;
  color: var(--ps-status-success-strong);
  margin-bottom: 8px;
}
.note-state { font-size: var(--ps-font-caption); color: var(--ps-text-secondary); display: flex; gap: 5px; align-items: center; }
.note-state.ok { color: var(--ps-status-success-strong); }
.note-state svg { width: 13px; height: 13px; }

/* ===== 确认弹层补充（共享层已有 overlay/box 骨架） ===== */
.confirm-box .confirm-text { line-height: 1.7; }
.confirm-box .warn { color: var(--ps-status-warning-text); font-weight: 600; }
.confirm-check { display: flex; align-items: center; gap: 6px; font-size: var(--ps-font-label); color: var(--ps-text-secondary); cursor: pointer; margin-bottom: 14px; }

/* ===== toast ===== */
.toast {
  position: fixed;
  left: 50%;
  top: 42%;
  transform: translate(-50%, -50%);
  max-width: 76%;
  border-radius: 10px;
  padding: 12px 20px;
  font-size: var(--ps-font-body);
  font-weight: 500;
  background: var(--ps-surface-panel);
  border: 1px solid var(--ps-border-default);
  box-shadow: var(--ps-shadow-pop);
  color: var(--ps-text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  z-index: 9;
  pointer-events: none;
}
.toast.ok { color: var(--ps-status-success-strong); border-color: color-mix(in srgb, var(--ps-status-success-strong) 35%, transparent); }
.toast.err { color: var(--ps-status-error-strong); border-color: color-mix(in srgb, var(--ps-status-error-strong) 35%, transparent); }

/* ===== 收起态：紧凑的纯图标入口 ===== */
.launcher {
  all: unset;
  box-sizing: border-box;
  cursor: pointer;
  touch-action: none;
  user-select: none;
  -webkit-user-select: none;
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  width: var(--ps-control-default);
  height: var(--ps-control-default);
  padding: 0;
  border: 1px solid var(--ps-border-warm);
  border-radius: var(--ps-radius-input);
  background: var(--ps-surface-panel);
  box-shadow: var(--ps-shadow-panel);
  color: var(--ps-text-primary);
}
.launcher:hover { background: var(--ps-surface-inset); }
.launcher:focus-visible { outline: 3px solid var(--ps-focus-ring-soft); outline-offset: 3px; }
.launcher .logo { width: var(--ps-space-5); height: var(--ps-space-5); }
/* D6：有新事项（生成完成未读或任务待确认/失败）→ 红点常亮，点开面板清除（静止属性，无脉动） */
.ball-dot {
  position: absolute;
  top: -2px;
  right: -2px;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--ps-status-error-strong);
  border: 2px solid var(--ps-surface-panel);
  pointer-events: none;
}
/* E8：活动中（生成中或后台任务运行中）→ 朱砂光晕明暗呼吸；只动 box-shadow（每帧叠加并保留
   基础面板阴影），禁止 transform 缩放/位移——球贴屏幕角落，位移会被误感知 */
.launcher.is-generating { animation: ps-arrive 0.2s ease, ps-ball-glow 2.4s ease-in-out infinite; }

@keyframes ps-breathe { 50% { opacity: 0.3; } }
@keyframes ps-ball-glow {
  0%, 100% { box-shadow: var(--ps-shadow-panel); }
  50% {
    box-shadow: var(--ps-shadow-panel),
      0 0 10px 2px color-mix(in srgb, var(--ps-action-primary) 40%, transparent);
  }
}
@keyframes ps-arrive {
  from { opacity: 0.2; transform: translateY(5px); }
  to { opacity: 1; transform: translateY(0); }
}
.launcher { animation: ps-arrive 0.2s ease; }

@media (prefers-reduced-motion: reduce) {
  .launcher, .launcher.is-generating { animation: none; } /* is-generating 降级为常态无光晕 */
  .breathing, .stream-cursor::after { animation: none; }
}

/* 窄面板自适应（V12 量级） */
@media (max-width: 420px) {
  .question-wrap { margin-bottom: 17px; }
  .session-name .session-title { max-width: 150px; }
}

::-webkit-scrollbar { width: 8px; height: 8px; }
::-webkit-scrollbar-thumb { background: var(--ps-border-default); border-radius: 4px; }
::-webkit-scrollbar-thumb:hover { background: var(--ps-border-strong); }
::-webkit-scrollbar-track { background: transparent; }
`;

/**
 * Shadow DOM 内总样式。顺序固定：
 * 1) :host reset（all:initial 会清掉自定义属性 → 必须先于 tokens.css）
 * 2) 共享层 tokens / base / components（主 agent 维护，颜色单一来源）
 * 3) 浮窗专属布局（SHELL_CSS，全部引用 --ps-* token）
 */
export const FLOAT_CSS = `
:host{all:initial}
${tokensCss}
${baseCss}
${componentsCss}
${SHELL_CSS}
`;
