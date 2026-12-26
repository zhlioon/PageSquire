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
  overscroll-behavior: contain;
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

/* 更多按钮待处理状态点（D9：直径 5px → 7px，右移/下移各 1px 保持原中心点与面板底色描边） */
.more-button { position: relative; }
.more-button.has-pending::after {
  content: "";
  position: absolute;
  right: 4px;
  top: 4px;
  width: 7px;
  height: 7px;
  background: var(--ps-action-primary);
  border-radius: 50%;
  box-shadow: 0 0 0 2px var(--ps-surface-panel);
}

/* 更多菜单（笔记与任务 / 设置） */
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
.question-with-quotes .sent-quotes { max-width: 100%; }
.question-with-quotes .sent-quotes:has(+ .question-body) {
  margin-bottom: var(--ps-space-2);
  padding-bottom: var(--ps-space-2);
  border-bottom: 1px solid var(--ps-border-default);
}
.question-with-quotes .quote-summary {
  max-width: 100%;
  min-height: 24px;
  padding: 0;
  border: 0;
  border-radius: var(--ps-radius-citation);
  background: transparent;
}
.question-body { white-space: pre-wrap; overflow-wrap: anywhere; }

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
  overscroll-behavior: contain;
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
.stream-status { display: block; color: var(--ps-text-secondary); font-size: var(--ps-font-body-lg); line-height: var(--ps-line-height-reading); }
.stream-status-dots { display: inline-flex; }
.stream-status-dots span { animation: ps-status-dot 1.2s ease-in-out infinite; }
.stream-status-dots span:nth-child(2) { animation-delay: 0.2s; }
.stream-status-dots span:nth-child(3) { animation-delay: 0.4s; }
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
.answer-content > :last-child, .answer-content > div > :last-child { margin-bottom: 0; }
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
  overscroll-behavior-x: contain;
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
.model-help-actions, .model-help {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--ps-space-2);
}
/* 操作区位于错误正文下方 8px（--ps-space-2），内容左对齐（flex 默认，不居中） */
.model-help-actions { margin-top: var(--ps-space-2); }
.model-help {
  color: var(--ps-text-secondary);
  font-size: var(--ps-font-label);
  padding-bottom: var(--ps-space-2);
}
.model-help-actions .text-button, .model-help .text-button { min-height: var(--ps-control-compact); }
/* 错误区描边操作按钮（重试／必须先改配置时的「去设置」）：
   次按钮的紧凑局部变体（浮窗错误区专用，不改全局 .secondary/.text-button 基础样式）。
   规格：白底（--ps-surface-panel）、1px 暖边界（--ps-border-warm）、主文字色、13px/500、
   高 32px（--ps-control-compact）、9px 圆角（--ps-radius-control）、16px 图标、图文间距 6px、
   左右内边距 12px；min-width 104px 使「重试」与「重试中…」两态等宽（后者实宽约 100px，
   留 4px 余量保证任何字体下两态都落到同一 min-width，无布局抖动）。 */
.answer-error .error-cta {
  background: var(--ps-surface-panel);
  border: 1px solid var(--ps-border-warm);
  border-radius: var(--ps-radius-control);
  color: var(--ps-text-primary);
  font-size: var(--ps-font-label);
  font-weight: var(--ps-weight-medium);
  height: var(--ps-control-compact);
  padding: 0 var(--ps-space-3);
  min-width: 104px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  flex: none;
}
.answer-error .error-cta:hover:not(:disabled) { background: var(--ps-surface-inset); }
.answer-error .error-cta svg { width: 16px; height: 16px; }
.chat-progress {
  font-size: var(--ps-font-label);
  color: var(--ps-text-secondary);
  margin-bottom: var(--ps-space-2);
  overflow-wrap: anywhere;
}
.chat-progress summary { cursor: pointer; padding-block: var(--ps-space-1); }
.chat-progress summary:hover { color: var(--ps-text-primary); }
.chat-progress summary:focus-visible { outline: 2px solid var(--ps-focus-ring); outline-offset: 2px; }
.chat-progress ol {
  margin: var(--ps-space-1) 0 var(--ps-space-3);
  padding: 0 0 0 var(--ps-space-3);
  border-left: 2px solid var(--ps-border-default);
  list-style: none;
}
.chat-progress li + li { margin-top: var(--ps-space-2); }
.progress-head { display: flex; gap: var(--ps-space-2); align-items: baseline; }
.progress-head > :first-child { color: var(--ps-text-primary); }
.progress-head > :last-child { font-size: var(--ps-font-caption); }
.progress-head .failed { color: var(--ps-status-error-text); }
.progress-head .partial, .progress-head .interrupted { color: var(--ps-status-warning-text); }
.progress-detail { white-space: pre-wrap; }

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
/* D8：任务层「本次未读」徽标（提醒色文字 + 淡底胶囊，轻量表达不加重色/阴影） */
.task-card .task-unread {
  flex: none;
  font-size: var(--ps-font-caption);
  line-height: 1;
  padding: 3px 7px;
  margin-top: 2px;
  border-radius: var(--ps-radius-pill);
  color: var(--ps-status-warning-text);
  background: var(--ps-status-warning-surface);
}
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

/* ===== 输入区（composer-box，高度随内容自适应——JS 内联 style 驱动，此处为兜底） ===== */
.composer-wrap {
  position: relative;
  flex-shrink: 0;
  padding: 16px 16px 16px;
  background: var(--ps-surface-panel);
}
.composer-wrap .composer-box > textarea {
  height: 32px;
  min-height: 32px;
  max-height: none;
  overflow-y: auto;
  overscroll-behavior: contain;
  resize: none;
}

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
.composer-box > textarea {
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
.composer-box > textarea::placeholder { color: var(--ps-text-secondary); }

.page-quote-button {
  position: fixed;
  z-index: 100;
  width: 24px;
  height: 24px;
  display: grid;
  place-items: center;
  border-radius: var(--ps-radius-control);
  color: var(--ps-action-primary);
  background: var(--ps-surface-raised);
  box-shadow: var(--ps-shadow-pop);
  user-select: none;
}
.page-quote-button svg { width: 15px; height: 15px; }
.page-quote-button:hover { background: var(--ps-action-soft); }

.quote-selection-action {
  position: absolute;
  z-index: 6;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: var(--ps-space-1);
  width: 104px;
  height: var(--ps-control-compact);
  border: 1px solid var(--ps-border-warm);
  border-radius: var(--ps-radius-control);
  background: var(--ps-surface-raised);
  box-shadow: var(--ps-shadow-pop);
  color: var(--ps-action-text);
  font-size: var(--ps-font-label);
  font-weight: var(--ps-weight-medium);
}
.quote-selection-action:hover { background: var(--ps-action-soft); }
.composer-quotes { margin-bottom: var(--ps-space-2); }
.quote-list-label {
  margin-bottom: var(--ps-space-1);
  color: var(--ps-text-secondary);
  font-size: var(--ps-font-caption);
}
.quote-list { margin: 0; padding: 0; list-style: none; }
.composer-quotes > .quote-list {
  display: grid;
  gap: var(--ps-space-1);
  max-height: min(32vh, 236px);
  overflow: auto;
  overscroll-behavior: contain;
}
.quote-row {
  min-width: 0;
  border: 1px solid var(--ps-border-default);
  border-radius: var(--ps-radius-control);
  background: var(--ps-surface-inset);
}
.quote-row-head { display: flex; align-items: center; }
.quote-expand {
  min-width: 0;
  min-height: var(--ps-control-compact);
  flex: 1;
  display: flex;
  gap: var(--ps-space-1);
  align-items: center;
  padding-inline: var(--ps-space-2) var(--ps-space-1);
  text-align: start;
  font-size: var(--ps-font-caption);
  color: var(--ps-text-primary);
}
.quote-expand:hover { color: var(--ps-action-text); }
.quote-expand svg { flex: none; color: var(--ps-icon-muted); }
.quote-expand span {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.quote-expand:focus-visible, .quote-remove:focus-visible { outline-offset: -2px; }
.quote-expand[aria-expanded="true"] svg:last-child { transform: rotate(180deg); }
.quote-remove { flex: none; }
.quote-row-detail { padding: 0 var(--ps-space-2) var(--ps-space-2); }
.quote-row-detail blockquote, .sent-quotes blockquote {
  margin: 0;
  border-inline-start: 2px solid var(--ps-border-warm);
  padding-inline-start: var(--ps-space-2);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font-size: var(--ps-font-caption);
  color: var(--ps-text-secondary);
}
.quote-row-detail blockquote { max-height: 105px; overflow: auto; overscroll-behavior: contain; }
.quote-question { margin-top: var(--ps-space-2); resize: none; }
.quote-question-summary {
  margin: 0 var(--ps-space-2) var(--ps-space-1);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--ps-font-caption);
  color: var(--ps-text-secondary);
}
.quote-show-all { min-height: var(--ps-control-compact); }
/* 引用摘要和浮层独立于对话流高度。 */
.composer-quotes { position: relative; margin-bottom: var(--ps-space-2); }
.sent-quotes { max-width: 90%; padding: 0; border: 0; }
.quote-summary {
  display: inline-flex;
  align-items: center;
  gap: var(--ps-space-1);
  max-width: 100%;
  min-height: var(--ps-control-compact);
  padding: 0 var(--ps-space-2);
  border: 1px solid var(--ps-border-default);
  border-radius: var(--ps-radius-pill);
  background: var(--ps-surface-inset);
  color: var(--ps-text-secondary);
  font-size: var(--ps-font-caption);
  text-align: left;
}
.quote-summary:hover { color: var(--ps-action-text); }
.quote-summary span { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
/* 引用清单悬浮层里的次要说明（B5）与网页选中条目的来源/超长标注（B2/B6）：
   12px 次要文字角色，不承担主要阅读内容 */
.quote-popover-note { font-size: var(--ps-font-caption); color: var(--ps-text-secondary); line-height: 1.7; margin: 0 0 8px; }
.quote-origin-note { font-size: var(--ps-font-caption); color: var(--ps-text-secondary); margin: 0 0 4px; }
.quote-popover {
  position: absolute;
  z-index: 7;
  width: min(340px, calc(100% - 16px));
  max-width: calc(100vw - 32px);
  max-height: min(45%, 300px);
  overflow: auto;
  overscroll-behavior: contain;
  padding: var(--ps-space-3);
  /* 与白底主面板分层：强边界 + 轻分区底 + 弹出阴影，浮层在浅/深网页上均一眼可辨 */
  border: 1px solid var(--ps-border-strong);
  border-radius: var(--ps-radius-control);
  background: var(--ps-surface-inset);
  box-shadow: var(--ps-shadow-pop);
  color: var(--ps-text-primary);
  font-size: var(--ps-font-caption);
}
.quote-popover-label, .quote-editor-head { color: var(--ps-text-secondary); }
.quote-popover-list { list-style: none; padding: 0; margin: var(--ps-space-2) 0 0; }
.quote-popover-list li { display: flex; gap: var(--ps-space-2); align-items: flex-start; padding: var(--ps-space-2) 0; }
.quote-popover-list li + li { border-top: 1px solid var(--ps-border-default); }
.quote-number { flex: none; color: var(--ps-action-text); font-weight: var(--ps-weight-medium); }
.quote-popover-content { flex: 1; min-width: 0; }
.quote-popover-content blockquote, .quote-editor blockquote {
  margin: 0;
  /* 复用引用块左竖线风格（与 .quote-row-detail blockquote 一致）标记摘录 */
  border-inline-start: 2px solid var(--ps-border-warm);
  padding-inline-start: var(--ps-space-2);
  max-height: 100px;
  overflow: auto;
  overscroll-behavior: contain;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: var(--ps-text-secondary);
}
.quote-popover-content p { margin: var(--ps-space-1) 0 0; white-space: pre-wrap; overflow-wrap: anywhere; }
/* 引用编辑态（在 .composer-box 内文档流渲染，沿用其边界/圆角/focus-within，自身不加边框与阴影）：
   来源行与摘录为 12px 次要文字角色；摘录左竖线共用上方 blockquote 规则（约 100px 内部滚动） */
.quote-editor {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  color: var(--ps-text-primary);
  font-size: var(--ps-font-caption);
}
.quote-editor-head { line-height: 1.7; }
.quote-editor .quote-origin-note { margin: var(--ps-space-1) 0 0; }
.quote-editor .quote-question {
  width: 100%;
  margin-top: var(--ps-space-2);
  /* 沿用 .field 观感但不出现第二层边框；高度由组件按内容实测（约 64→120px 后内部滚动） */
  border: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
}
.quote-editor-actions { display: flex; justify-content: flex-end; margin-top: var(--ps-space-2); }
.quote-editor-actions .primary { min-height: var(--ps-control-compact); padding: 4px 12px; }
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
/* 生成中的「停止」按钮（R8）：与发送并存、不占用主操作位——中性样式：
   轻分区底、主文字色图标，尺寸与发送一致（32×32、9px 圆角） */
.stop-btn {
  width: 32px;
  height: 32px;
  border-radius: 9px;
  background: var(--ps-surface-inset);
  color: var(--ps-text-primary);
  display: flex;
  align-items: center;
  justify-content: center;
  flex: none;
}
.stop-btn:hover { background: var(--ps-border-default); }
.stop-btn svg { width: 17px; height: 17px; }

/* 图片与截图。缩略图按输入顺序排列，长列表仅在输入框内横向滚动。 */
.composer-tools { flex: 1 1 auto; min-width: 132px; }
.composer-tools .source-trigger { flex: 0 1 auto; }
.composer-actions > .source-trigger { flex: 0 1 auto; }
.composer-actions > .source-trigger svg:first-child { display: none; }
.composer-actions > .source-trigger, .composer-tools .source-trigger { min-width: 32px; }
@media (max-width: 360px) {
  .composer-actions { gap: 2px; flex-wrap: wrap; }
  .composer-tools { gap: 0; min-width: 116px; }
  .composer-tools .source-trigger { min-width: 24px; }
  .composer-tools .source-trigger svg:last-of-type { display: none; }
}
.visual-list {
  display: flex;
  gap: var(--ps-space-2);
  max-width: 100%;
  padding: 5px;
  overflow: auto;
  overscroll-behavior: contain;
}
.visual-list.sent { flex-wrap: wrap; gap: var(--ps-space-2); }
.visual-item { position: relative; flex: none; }
.visual-list.sent .visual-item { display: flex; align-items: center; gap: var(--ps-space-2); max-width: 100%; }
.visual-sent-note { white-space: pre-wrap; overflow-wrap: anywhere; font-size: var(--ps-font-label); }
.visual-thumb {
  display: grid; place-items: center; position: relative; flex: none;
  width: 66px; height: 58px; overflow: hidden;
  background: var(--ps-surface-inset);
  border: 1px solid var(--ps-border-warm); border-radius: var(--ps-radius-control);
}
.visual-thumb:hover { border-color: var(--ps-action-primary); }
.visual-thumb > svg, .visual-remove.icon-button {
  position: absolute; right: 0; bottom: 0; width: 20px; height: 20px; padding: 2px;
  border-radius: var(--ps-radius-citation); background: var(--ps-surface-panel); color: var(--ps-icon-muted);
}
.visual-remove.icon-button { top: -4px; right: -4px; width: 23px; height: 23px; border: 1px solid var(--ps-border-default); }
.visual-remove.icon-button:hover { color: var(--ps-action-primary); }
.visual-number {
  position: absolute; top: 1px; left: 1px;
  min-width: 20px; line-height: 20px; text-align: center; pointer-events: none;
  font-size: var(--ps-font-caption); font-weight: var(--ps-weight-medium);
  color: var(--ps-action-on); background: var(--ps-action-primary);
  border-radius: var(--ps-radius-citation);
}
.visual-image { display: block; width: 100%; height: 100%; min-height: 0; min-width: 0; pointer-events: none; }
.visual-missing, .visual-status { font-size: var(--ps-font-caption); color: var(--ps-text-secondary); }
.visual-status { display: block; margin-bottom: var(--ps-space-1); overflow-wrap: anywhere; }
.visual-status button { margin-left: var(--ps-space-2); }
.visual-status[role=alert], .visual-bar [role=alert] { color: var(--ps-status-error-text); }
.visual-preview, .visual-bar {
  padding: var(--ps-space-3);
  color: var(--ps-text-primary); background: var(--ps-surface-raised);
  border: 1px solid var(--ps-border-default); border-radius: var(--ps-radius-input);
  box-shadow: var(--ps-shadow-pop); font-size: var(--ps-font-label);
  overflow-wrap: anywhere; text-align: left;
}
.visual-preview {
  width: min(780px, 94vw); max-height: 92vh; overflow: auto; overscroll-behavior: contain;
  margin: auto; white-space: normal;
}
.visual-preview::backdrop { background: rgb(0 0 0 / .38); }
.visual-preview > .visual-image { height: min(56vh, 560px); margin-block: var(--ps-space-2); background: var(--ps-surface-inset); }
.visual-tools { display: flex; align-items: center; justify-content: end; gap: var(--ps-space-2); }
.visual-tools + .visual-tools { margin-top: var(--ps-space-2); }
.visual-tools > span { margin-right: auto; }
.visual-tools button { flex: none; }
.visual-tools .field { resize: none; min-width: 0; overscroll-behavior: contain; }
.visual-tools .text-button { padding-inline: var(--ps-space-2); min-height: var(--ps-control-compact); }

/* 将冻结画面覆盖在现有浮窗上，保留编辑器、滚动位置和组件状态。 */
.visual-capture {
  position: fixed; inset: 0; z-index: 2147483647; outline: none !important;
  overscroll-behavior: none; isolation: isolate;
}
.visual-capture ~ * { visibility: hidden; }
.visual-stage { position: absolute; inset: 0; cursor: crosshair; touch-action: none; user-select: none; }
.visual-area {
  position: absolute; border: 2px solid var(--ps-action-primary);
  outline: 1px solid var(--ps-surface-panel); cursor: move;
}
.visual-area.hover, .visual-area.active {
  z-index: 1; box-shadow: 0 0 0 100vmax rgb(0 0 0 / .28);
}
.visual-area.hover { pointer-events: none; }
.visual-area:focus-visible { outline: 3px solid var(--ps-action-on); }
.visual-area [data-handle] {
  position: absolute; transform: translate(-50%, -50%); width: 12px; height: 12px;
  background: var(--ps-action-primary); border: 2px solid var(--ps-action-on); border-radius: 3px;
}
.visual-bar {
  position: absolute; left: 50%; transform: translateX(-50%); bottom: 12px; z-index: 2;
  width: min(454px, calc(100vw - 16px)); max-height: calc(100vh - 24px);
  overflow: auto; overscroll-behavior: contain;
}
.visual-bar.top { bottom: auto; top: 12px; }
.visual-bar .field { flex: 1; }
.visual-bar .visual-tools:has(.secondary) { flex-wrap: wrap; }

/* 待发送队列条（R7）：composer-wrap 内、composer-box 之上的轻量状态条——
   辅助文字角色、4px 尺度间距；不加大边框与阴影、不用大面积强调色、不加悬浮层 */
.queue-bar { margin-bottom: var(--ps-space-2); min-width: 0; }
.queue-bar-row {
  display: flex;
  align-items: center;
  gap: var(--ps-space-2);
  min-width: 0;
}
.queue-toggle {
  display: inline-flex;
  align-items: center;
  gap: var(--ps-space-1);
  font-size: var(--ps-font-caption);
  color: var(--ps-text-secondary);
  padding: 2px var(--ps-space-2);
  border-radius: 6px;
  min-height: 24px;
  flex: none;
}
.queue-toggle:hover { background: var(--ps-surface-inset); color: var(--ps-text-primary); }
.queue-reason {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--ps-font-caption);
  color: var(--ps-text-secondary);
}
.queue-resume { flex: none; }
.queue-list {
  margin: var(--ps-space-1) 0 0;
  padding: 0;
  list-style: none;
  max-height: 160px;
  overflow-y: auto;
  overscroll-behavior: contain;
}
.queue-item {
  display: flex;
  align-items: center;
  gap: var(--ps-space-2);
  min-height: 28px;
  padding: 2px var(--ps-space-1);
}
.queue-item + .queue-item { border-top: 1px solid var(--ps-border-default); }
.queue-index {
  flex: none;
  min-width: 16px;
  text-align: right;
  font-size: var(--ps-font-caption);
  color: var(--ps-text-secondary);
  font-variant-numeric: tabular-nums;
}
.queue-summary {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--ps-font-label);
  color: var(--ps-text-primary);
}
.queue-cancel {
  flex: none;
  width: 22px;
  height: 22px;
  border-radius: 5px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--ps-icon-muted);
}
.queue-cancel:hover { background: var(--ps-surface-inset); color: var(--ps-text-primary); }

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
.cmd-form textarea { min-height: 54px; resize: vertical; overscroll-behavior: contain; }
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
  /* 横向一律不许滚动：触控板左右滑动不得把整列平移出去；纵向照常滚动 */
  overflow: hidden auto;
  flex: 1;
  overscroll-behavior: contain;
  touch-action: pan-y;
  scrollbar-width: thin;
  scrollbar-color: var(--ps-border-default) transparent;
}
.layer-content h3 { font-size: var(--ps-font-label); font-weight: 600; margin: 24px 0 12px; }
.layer-content h3:first-child { margin-top: 0; }
.layer-caption { font-size: var(--ps-font-label); color: var(--ps-text-secondary); line-height: 1.8; margin: 0 0 18px; }
/* layer-bottom 内的行内说明文字（如「已读取原文」的页码指示）：与 layer-caption 同字号同色，随弹层底部布局不另留外边距 */
.layer-page-indicator { font-size: var(--ps-font-label); color: var(--ps-text-secondary); margin: 0; }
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
/* 预览行须为块级，行内元素的 nowrap/ellipsis 截断不生效，会把滚动区撑出横向可滚范围 */
.history-preview { display: block; font-size: var(--ps-font-caption); color: var(--ps-text-secondary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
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

/* ===== 内嵌笔记卡片（统一笔记卡片，遵循 DESIGN.md 6.1 卡片基础规格与 3.2 阅读排版） ===== */
/* 卡片上方同轮模型文字块（文字在上、卡片在下）：文字与卡片的间距按共享尺度取 --ps-space-3 */
.note-card-text {
  margin-bottom: var(--ps-space-3);
}
.note-card {
  min-width: 0;
  background: var(--ps-surface-panel);
  border: 1px solid #e7e1d9;
  border-radius: 11px;
  padding: 18px 18px 15px;
  transition: border-color var(--ps-duration-normal) ease, box-shadow var(--ps-duration-normal) ease;
}
.note-card.is-highlighted {
  border-color: var(--ps-action-primary);
  box-shadow: 0 0 0 3px var(--ps-action-soft);
}
.note-card-head {
  display: flex;
  align-items: flex-start;
  gap: var(--ps-space-2);
  margin: 0 0 var(--ps-space-3);
  min-width: 0;
}
.note-card-badge {
  flex: none;
  margin-top: 1px;
  padding: 2px 7px;
  line-height: 1.5;
}
.note-card-title {
  margin: 0;
  min-width: 0;
  flex: 1;
  font-size: var(--ps-font-body);
  font-weight: var(--ps-weight-medium);
  line-height: 1.65;
  color: #46392f;
  overflow-wrap: anywhere;
}
.note-card-meta {
  display: flex;
  flex-direction: column;
  gap: var(--ps-space-1);
  margin: 0 0 var(--ps-space-3);
  padding: var(--ps-space-2) 10px;
  background: var(--ps-surface-inset);
  border: 1px solid var(--ps-border-default);
  border-radius: 8px;
  font-size: var(--ps-font-caption);
  line-height: 1.65;
  min-width: 0;
}
.note-meta-row {
  display: flex;
  align-items: baseline;
  gap: var(--ps-space-2);
  min-width: 0;
}
.note-meta-pair {
  display: flex;
  flex-wrap: wrap;
  column-gap: var(--ps-space-4);
  row-gap: var(--ps-space-1);
  min-width: 0;
}
.note-meta-item {
  display: inline-flex;
  align-items: baseline;
  gap: var(--ps-space-2);
  min-width: 0;
  max-width: 100%;
}
.note-meta-label {
  flex: none;
  width: 28px;
  color: var(--ps-text-secondary);
  white-space: nowrap;
}
.note-meta-value {
  min-width: 0;
  color: var(--ps-text-primary);
  overflow-wrap: anywhere;
}
.note-meta-source {
  flex: 1 1 auto;
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.note-meta-link {
  color: var(--ps-action-text);
}
.note-meta-link:hover {
  text-decoration: underline;
}
.note-meta-date {
  font-variant-numeric: tabular-nums;
}
.note-meta-empty {
  color: var(--ps-text-secondary);
}
.note-meta-tags {
  flex: 1 1 auto;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--ps-space-1);
  min-width: 0;
}
.note-meta-tag {
  padding: 1px 6px;
  line-height: 1.5;
  max-width: 100%;
  overflow-wrap: anywhere;
}
.note-card-body {
  padding-bottom: var(--ps-space-3);
  border-bottom: 1px solid var(--ps-border-default);
}
.note-card-empty {
  color: var(--ps-text-secondary);
  margin: 0;
}
.note-card-status {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  margin-top: var(--ps-space-3);
  font-size: var(--ps-font-caption);
  font-weight: var(--ps-weight-regular);
  line-height: 1.7;
  color: #786e64;
}
.note-card-status.is-draft {
  color: var(--ps-status-warning-text);
}
.note-card-status.is-saved {
  color: var(--ps-status-success-text);
}
.note-card-status-tag,
.note-card-sep,
.note-card-time {
  flex: none;
  white-space: nowrap;
}
.note-card-path {
  min-width: 0;
  flex: 0 1 auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.note-card-error {
  margin-top: var(--ps-space-3);
  padding: 8px 10px;
  border-radius: 8px;
  font-size: var(--ps-font-caption);
  line-height: 1.7;
  color: var(--ps-status-error-text);
  background: var(--ps-status-error-surface);
  border: 1px solid color-mix(in srgb, var(--ps-status-error-strong) 30%, transparent);
  overflow-wrap: anywhere;
}
.note-card-actions {
  display: flex;
  align-items: center;
  gap: var(--ps-space-3);
  margin-top: var(--ps-space-3);
  flex-wrap: wrap;
}
.note-card-actions .note-card-open {
  margin-left: auto;
  min-height: 28px;
}
.note-card-edit {
  display: flex;
  flex-direction: column;
  gap: var(--ps-space-3);
  min-width: 0;
}
.note-card-edit .field {
  min-width: 0;
}
.note-card-edit-meta {
  display: flex;
  flex-direction: column;
  gap: var(--ps-space-2);
  min-width: 0;
}
.note-card-edit-row {
  display: flex;
  flex-wrap: wrap;
  gap: var(--ps-space-2);
  min-width: 0;
}
.note-card-edit-field {
  display: flex;
  flex-direction: column;
  gap: var(--ps-space-1);
  min-width: 0;
}
.note-card-edit-field.is-type {
  flex: 1 1 104px;
}
.note-card-edit-field.is-date {
  flex: 1.5 1 154px;
}
.note-card-field-label {
  display: block;
  font-size: var(--ps-font-caption);
  font-weight: var(--ps-weight-medium);
  color: var(--ps-text-secondary);
}
.note-card-edit-body {
  min-height: 180px;
  resize: vertical;
  overscroll-behavior: contain;
  line-height: var(--ps-line-height-body);
  font-family: var(--ps-font);
}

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
/* E8：活动中（生成中或后台任务运行中）→ 朱砂描边与多层亮环光晕明暗呼吸；只动
   border-color 与 box-shadow（保留基础面板阴影，混入亮白以兼顾纯黑与纯白宿主页对比度），
   禁止 transform 缩放/位移——球贴屏幕角落，位移会被误感知 */
.launcher.is-generating { animation: ps-arrive 0.2s ease, ps-ball-glow 2.4s ease-in-out infinite; }

@keyframes ps-breathe { 50% { opacity: 0.3; } }
@keyframes ps-status-dot { 0%, 60%, 100% { opacity: 0.25; } 30% { opacity: 1; } }
@keyframes ps-ball-glow {
  0%, 100% {
    border-color: var(--ps-border-warm);
    box-shadow:
      var(--ps-shadow-panel),
      inset 0 0 0 0 color-mix(in srgb, var(--ps-action-primary) 0%, transparent),
      0 0 0 0 color-mix(in srgb, var(--ps-action-primary) 0%, transparent),
      0 0 0 0 color-mix(in srgb, var(--ps-action-primary) 0%, transparent),
      0 0 0 0 color-mix(in srgb, var(--ps-action-primary) 0%, transparent);
  }
  50% {
    border-color: color-mix(in srgb, var(--ps-action-primary) 85%, var(--ps-action-on));
    box-shadow:
      var(--ps-shadow-panel),
      inset 0 0 0 1px color-mix(in srgb, var(--ps-action-primary) 42%, transparent),
      0 0 0 2px color-mix(in srgb, color-mix(in srgb, var(--ps-action-primary) 72%, var(--ps-action-on)) 90%, transparent),
      0 0 12px 3px color-mix(in srgb, color-mix(in srgb, var(--ps-action-primary) 72%, var(--ps-action-on)) 78%, transparent),
      0 0 20px 5px color-mix(in srgb, color-mix(in srgb, var(--ps-action-primary) 62%, var(--ps-action-on)) 45%, transparent);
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
  .stream-status-dots span { animation: none; opacity: 1; }
  .note-card { transition: none; }
}

@media (max-width: 376px) {
  .resize-handle { display: none; }
  .composer-actions { gap: var(--ps-space-1); }
  .source-trigger { gap: var(--ps-space-1); padding-inline: 2px; }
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

/* ===== 快捷提问小窗（网页选区附近；position:fixed 视口坐标，Shadow DOM 根下与 .panel 同级，
   白底抬升表面 + 强边界 + 弹出阴影，与 .quote-popover 同一体系；z-index 高于划选图标 100） ===== */
.quick-ask {
  position: fixed;
  z-index: 120;
  display: flex;
  flex-direction: column;
  gap: var(--ps-space-2);
  width: min(360px, calc(100vw - 16px));
  padding: var(--ps-space-3);
  border: 1px solid var(--ps-border-strong);
  border-radius: var(--ps-radius-control);
  background: var(--ps-surface-panel);
  box-shadow: var(--ps-shadow-pop);
  color: var(--ps-text-primary);
  overscroll-behavior: contain;
}
.quick-ask-quote {
  flex: none;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-size: var(--ps-font-caption);
  line-height: 1.7;
}
.quick-ask-quote-note { flex: none; margin: 0; font-size: var(--ps-font-caption); line-height: 1.7; color: var(--ps-text-secondary); }
/* 追问输入框：.field 观感（暖边界、8px 圆角、13px），自动增高到 120px 后内部滚动；
   行内裁剪兜底用 clip-path（外扩 3px）：限高容器里输入框高度由脚本压回行内可用空间，
   真正越出行界的部分仍被裁掉（不遮引用行、不越出容器），而输入框外侧 2px 的焦点环
   （outline 2px）落在 3px 外扩之内，四边完整可见（overflow:hidden 会把它裁掉） */
.quick-ask-row { flex: 1 1 auto; min-height: 0; clip-path: inset(-3px); display: flex; gap: var(--ps-space-2); align-items: flex-end; }
.quick-ask-input {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 42px;
  max-height: 120px;
  border: 1px solid var(--ps-border-warm);
  border-radius: 8px;
  padding: 10px 11px;
  background: var(--ps-surface-panel);
  font-size: var(--ps-font-label);
  line-height: 1.7;
  color: var(--ps-text-primary);
  resize: none;
  overflow-y: auto;
  overscroll-behavior: contain;
}
.quick-ask-input::placeholder { color: var(--ps-text-disabled); }
.quick-ask-input:focus-visible { outline: 2px solid var(--ps-focus-ring); outline-offset: 0; }
.quick-ask-row .send { flex: none; }
/* 提示行：排队/队列满/错误/模型引导；错误用状态色文字，其余低强调 */
.quick-ask-hint {
  flex: none;
  display: flex;
  gap: var(--ps-space-2);
  align-items: baseline;
  font-size: var(--ps-font-caption);
  line-height: 1.7;
  color: var(--ps-text-secondary);
}
.quick-ask-hint-err { color: var(--ps-status-error-text); }
.quick-ask-hint-busy { color: var(--ps-text-secondary); }
/* 收起动画残影：本体已卸下，残影独立缩小淡出，不拦截网页点击与划选 */
.quick-ask-ghost { pointer-events: none; }

@media (prefers-reduced-motion: reduce) {
  .quick-ask, .quick-ask-ghost { animation: none; transition: none; }
}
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
