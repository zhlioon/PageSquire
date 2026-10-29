// 浮窗 Shadow DOM 内样式（隔离，不污染页面）
export const FLOAT_CSS = `
:host {
  all: initial;
  position: fixed;
  z-index: 2147483647;
  font-family: "Segoe UI", "Microsoft YaHei", system-ui, -apple-system, sans-serif;
  --ps-ink: #18303a;
  --ps-coral: #ff7963;
  --ps-coral-deep: #ae473a;
  --ps-coral-soft: #fff0eb;
  --ps-paper: #fff8f0;
  --ps-canvas: #f2f5f3;
  --ps-line: #dbe4e1;
  --ps-muted: #5f7074;
}
* { box-sizing: border-box; margin: 0; padding: 0; }
:host([data-hidden]) { display: none; }

.panel {
  position: relative;
  width: 400px;
  height: min(620px, calc(100vh - 40px));
  background: var(--ps-paper);
  border-radius: 18px;
  box-shadow: 0 16px 44px rgba(24, 48, 58, 0.22), 0 0 0 1px rgba(24, 48, 58, 0.10);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  color: var(--ps-ink);
  font-size: 14px;
  line-height: 1.6;
}

/* 1b 顶栏 = logo + Tab（对话/任务/历史）+ 新对话 + 收起；高度定值供 .drawer 顶部让位 */
.header {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 50px;
  padding: 0 12px;
  background: var(--ps-ink);
  color: #fff;
  flex: 0 0 auto;
  /* U5：按住 header 空白区可拖动面板 */
  cursor: move;
  user-select: none;
  -webkit-user-select: none;
  touch-action: none;
}
.header .logo { width: 25px; height: 25px; border-radius: 7px; flex: 0 0 auto; }
.tabs { display: flex; gap: 4px; flex: 1; justify-content: center; min-width: 0; }
.tab {
  position: relative;
  border: none;
  background: rgba(255,255,255,0.10);
  color: rgba(255,255,255,0.78);
  border-radius: 9px;
  padding: 5px 14px;
  font: inherit;
  font-size: 13px;
  cursor: pointer;
  font-weight: 600;
}
.tab:hover { background: rgba(255,255,255,0.2); color: #fff; }
.tab.on { background: var(--ps-coral); color: var(--ps-ink); }
/* 任务 Tab 徽标：运行中+待确认数（绿底白字小圆；为 0 不渲染） */
.tab .badge {
  position: absolute;
  right: -3px;
  top: -3px;
  min-width: 16px;
  height: 16px;
  background: #10b981;
  color: #fff;
  border-radius: 8px;
  font-size: 10px;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0 4px;
  font-weight: 700;
}
.iconbtn {
  border: none;
  background: rgba(255,255,255,0.14);
  color: #fff;
  border-radius: 8px;
  width: 28px; height: 28px;
  cursor: pointer;
  display: inline-flex; align-items: center; justify-content: center;
  transition: background .15s;
  flex: 0 0 auto;
}
.iconbtn:hover { background: rgba(255,255,255,0.28); }
.iconbtn svg { width: 15px; height: 15px; }
.iconbtn.accent { background: var(--ps-coral); color: var(--ps-ink); }
.iconbtn.accent:hover { background: #ff9a88; }

/* Tab 页容器与页头（任务/历史页共用） */
.panes { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.pane { flex: 1; min-height: 0; display: none; flex-direction: column; }
.pane.on { display: flex; }
.pane-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--ps-line);
  font-weight: 700;
  font-size: 13.5px;
  flex: 0 0 auto;
}
.pane-head .sp { flex: 1; }

/* 任务页列表（行样式参照原型 .task-row/.status-chip；规则对齐 popup 任务台） */
.task-scroll {
  flex: 1;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.task-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 10px;
  border-radius: 10px;
  background: #fff;
  border: 1px solid var(--ps-line);
}
.task-row.clickable { cursor: pointer; }
.task-row.clickable:hover { background: var(--ps-canvas); }
.task-row .info { flex: 1; min-width: 0; }
.task-row .t {
  font-size: 13px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.task-row .d { font-size: 11px; color: #78898d; }
/* R3 任务行删除按钮：hover 显隐（参照历史 Tab 会话删除）；先停后删窗口期显示"停止中…" */
.task-row .del {
  border: none; background: none; color: #c2c7d1; cursor: pointer;
  visibility: hidden; padding: 4px; flex: 0  0 auto;
  display: inline-flex; align-items: center; justify-content: center;
  font: inherit; font-size: 11px;
}
.task-row:hover .del { visibility: visible; }
.task-row .del:hover { color: #dc2626; }
.task-row .del:disabled { cursor: default; color: #a8b4b8; }
.task-row .del .stopping { white-space: nowrap; }
.status-chip {
  font-size: 11px;
  border-radius: 999px;
  padding: 2px 9px;
  flex: 0 0 auto;
  background: var(--ps-canvas);
  color: var(--ps-muted);
}
.status-chip.run { background: var(--ps-coral-soft); color: var(--ps-coral-deep); }
.status-chip.review { background: #fff7ed; color: #b45309; font-weight: 600; }
.status-chip.ok { background: #ecfdf5; color: #047857; }
.empty-pane {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  color: #78898d;
  font-size: 12.5px;
  text-align: center;
  padding: 30px;
  line-height: 1.8;
}

/* C3 引用面板 */
.source-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 10px;
  border-radius: 10px;
}
.source-item:hover { background: var(--ps-canvas); }
.source-item.excl { opacity: 0.66; }
.source-item .info { flex: 1; min-width: 0; }
.source-item .t {
  font-size: 13px;
  color: var(--ps-ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.source-item .d { font-size: 11px; color: #78898d; }
.source-item .d.url {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.pinbtn {
  border: 1px solid var(--ps-line);
  background: #fff;
  color: var(--ps-muted);
  border-radius: 999px;
  padding: 4px 10px;
  font-size: 11.5px;
  cursor: pointer;
  flex: 0 0 auto;
}
.pinbtn:hover { border-color: var(--ps-coral-deep); color: var(--ps-coral-deep); }
.pinbtn.on {
  background: var(--ps-coral-soft);
  border-color: #ffc5b9;
  color: var(--ps-coral-deep);
  font-weight: 600;
}
/* C5 字幕源徽标（始终进入上下文，无固定语义）；预览入口改造后是可点按钮 */
.subtag {
  border: 1px solid #ffc5b9;
  background: var(--ps-coral-soft);
  color: var(--ps-coral-deep);
  border-radius: 999px;
  padding: 4px 10px;
  font-family: inherit;
  font-size: 11.5px;
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
}
.subtag:hover { background: #ffe4da; border-color: #ffab98; }
.empty-src {
  padding: 26px 18px;
  text-align: center;
  color: #78898d;
  font-size: 12.5px;
  line-height: 1.7;
}

/* 字幕预览面板（subtitle-preview drawer）：带时间戳逐行全文 + 复制/存入动作条 */
.drawer-head .sub-meta {
  flex: 0 0 auto;
  font-size: 11.5px;
  font-weight: 400;
  color: var(--ps-muted);
  white-space: nowrap;
}
.sub-head {
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 10px 14px 0;
}
.sub-warn {
  font-size: 11.5px;
  color: #b45309;
  background: #fff7ed;
  border: 1px solid #fed7aa;
  border-radius: 8px;
  padding: 5px 9px;
  line-height: 1.5;
}
.sub-lines {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 10px 14px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 12.5px;
  line-height: 1.55;
  background: #fff;
}
.sub-loading { color: var(--ps-muted); padding: 20px 0; text-align: center; }
.sub-line { display: flex; gap: 8px; align-items: baseline; word-break: break-word; }
.sub-ts {
  flex: 0 0 auto;
  color: var(--ps-muted);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
.sub-actions {
  flex: 0 0 auto;
  display: flex;
  gap: 8px;
  padding: 10px 14px;
  border-top: 1px solid var(--ps-line);
}
.sub-actions button:disabled { opacity: .55; cursor: default; }

/* 1h H2：消息区定位包装——回底悬浮钮的定位基准（absolute 相对它，不随内容滚动） */
.msg-wrap { position: relative; flex: 1; min-height: 0; display: flex; }

.messages {
  flex: 1;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 14px 14px 8px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  background: var(--ps-canvas);
}
/* 1h H2：回到底部悬浮钮（未钉底且内容可滚时出现）：消息区右下角内侧 36px 圆钮，
   深 ink 半透明底 + 白色下箭头（.iconbtn 的反色适配浅色消息背景）+ 阴影；
   刻意不加过渡/动画——prefers-reduced-motion 下无需降级 */
.scroll-bottom-btn {
  position: absolute;
  right: 14px;
  bottom: 12px;
  width: 36px;
  height: 36px;
  border: none;
  border-radius: 50%;
  background: rgba(24, 48, 58, 0.80);
  color: #fff;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-shadow: 0 4px 14px rgba(24, 48, 58, 0.28);
  z-index: 4;
}
.scroll-bottom-btn:hover { background: rgba(24, 48, 58, 0.94); }
.scroll-bottom-btn svg { width: 17px; height: 17px; }
.msg { max-width: 88%; display: flex; flex-direction: column; gap: 4px; }
.msg.user { align-self: flex-end; align-items: flex-end; }
.msg.ai { align-self: flex-start; align-items: flex-start; }

.bubble {
  padding: 9px 12px;
  border-radius: 14px;
  white-space: normal;
  word-break: break-word;
}
.msg.user .bubble {
  background: var(--ps-ink);
  color: #fff;
  border-bottom-right-radius: 4px;
}
.msg.ai .bubble {
  background: #fff;
  border: 1px solid var(--ps-line);
  border-bottom-left-radius: 4px;
  width: 100%;
}
.bubble.md p { margin: 0 0 6px; }
.bubble.md p:last-child { margin-bottom: 0; }
.bubble.md h1,.bubble.md h2,.bubble.md h3,.bubble.md h4 { margin: 8px 0 4px; font-size: 1.02em; }
.bubble.md h1 { font-size: 1.15em; } .bubble.md h2 { font-size: 1.1em; }
.bubble.md ul,.bubble.md ol { margin: 4px 0 6px; padding-left: 20px; }
.bubble.md pre {
  background: var(--ps-canvas); border-radius: 8px; padding: 8px 10px;
  overflow-x: auto; margin: 6px 0; font-size: 12.5px;
}
.bubble.md code { background: var(--ps-canvas); border-radius: 4px; padding: 1px 5px; font-size: 12.5px; }
.bubble.md pre code { background: none; padding: 0; }
.bubble.md blockquote { border-left: 3px solid #ffc5b9; padding-left: 10px; color: #555; margin: 6px 0; }
.bubble.md a { color: var(--ps-coral-deep); }
.bubble.md hr { border: none; border-top: 1px solid #e5e7eb; margin: 8px 0; }

.stamp-chip {
  font-size: 11.5px;
  color: var(--ps-coral-deep);
  background: var(--ps-coral-soft);
  border-radius: 999px;
  padding: 2px 10px;
  max-width: 100%;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.msg .meta {
  font-size: 10.5px;
  color: #7f8d90;
  /* D8：时间戳默认隐藏，hover 消息时显示（随操作行一起） */
  opacity: 0;
  transition: opacity .12s;
}
.msg:hover .meta { opacity: 1; }
.error-bubble {
  background: #fef2f2 !important;
  border: 1px solid #fecaca !important;
  color: #b91c1c !important;
}
.cursor {
  display: inline-block; width: 7px; height: 15px;
  background: var(--ps-coral); vertical-align: -2px; margin-left: 2px;
  animation: psblink 1s steps(2) infinite; border-radius: 1px;
}
@keyframes psblink { 0%{opacity:1} 50%{opacity:0} 100%{opacity:1} }

.empty {
  flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center;
  color: var(--ps-muted); gap: 8px; padding: 20px; text-align: center;
}
.empty-icon { width: 48px; height: 48px; margin-bottom: 4px; border-radius: 13px; }

/* 会话绑定标签页：空白首屏「继续最近会话」chips（跨页续聊入口，风格对齐 session-item 的克制样式） */
.continue-chips {
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 0 18px 18px;
}
.continue-title { font-size: 11.5px; color: var(--ps-muted); }
.continue-chip {
  display: flex; flex-direction: column; align-items: flex-start; gap: 1px;
  text-align: left; font: inherit; cursor: pointer;
  border: 1px solid var(--ps-line); background: #fff; border-radius: 10px;
  padding: 8px 12px;
}
.continue-chip:hover { border-color: var(--ps-coral); background: var(--ps-coral-soft); }
.continue-chip .t {
  font-size: 13px; color: var(--ps-ink);
  max-width: 100%; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.continue-chip .d { font-size: 11px; color: #78898d; }
.continue-more {
  border: none; background: none; cursor: pointer; font: inherit;
  font-size: 12px; color: var(--ps-coral-deep);
  align-self: flex-start; padding: 2px 2px 0;
}
.continue-more:hover { text-decoration: underline; }

/* 抽屉（引用面板/审阅画布）：从 Tab 栏下方展开（top 让位 header，Tab 在画布打开时仍可点） */
.drawer {
  position: absolute;
  left: 0; right: 0; bottom: 0; top: 50px;
  background: var(--ps-paper);
  display: flex; flex-direction: column;
  z-index: 5;
  border-top: 1px solid var(--ps-line);
}
.drawer .drawer-head {
  display: flex; align-items: center; gap: 8px; padding: 12px 14px;
  border-bottom: 1px solid var(--ps-line); font-weight: 700;
}
.drawer .drawer-head .sp { flex: 1; }
.session-list { flex: 1; overflow-y: auto; padding: 8px; overscroll-behavior: contain; }
.session-item {
  display: flex; align-items: center; gap: 8px;
  padding: 9px 10px; border-radius: 10px; cursor: pointer;
}
.session-item:hover { background: var(--ps-canvas); }
.session-item.active { background: var(--ps-coral-soft); }
.session-item .info { flex: 1; min-width: 0; }
.session-item .t {
  font-size: 13px; color: var(--ps-ink);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.session-item .d { font-size: 11px; color: #78898d; }
.session-item .del {
  border: none; background: none; color: #c2c7d1; cursor: pointer; font-size: 15px;
  visibility: hidden; padding: 4px;
}
.session-item:hover .del { visibility: visible; }
.session-item .del:hover { color: #dc2626; }

/* 审阅画布（浮窗内编辑笔记草稿；R5 起唯一形态，列表视图已删） */
.rev-editor {
  flex: 1;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 7px;
}
/* E3 画布头部固定布局：标题区（两行 clamp）与提示行各自独立块纵向堆叠、互不侵占——
   failed 态错误文案三行以上时整体换行显示，绝不遮标题（flex 子项禁缩防挤压重叠） */
.rev-head {
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.rev-title {
  font-size: 13.5px;
  font-weight: 700;
  flex: 0 0 auto;
  /* D1：标题区在上，最多两行后省略（换行长标题不再与提示行重叠） */
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
}
.rev-label {
  font-size: 11.5px;
  color: var(--ps-muted);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.prev-toggle {
  border: 1px solid var(--ps-line);
  background: #fff;
  color: var(--ps-coral-deep);
  border-radius: 999px;
  font-size: 11px;
  padding: 1px 9px;
  cursor: pointer;
  flex: 0 0 auto;
}
.prev-toggle:hover { border-color: var(--ps-coral-deep); }
.rev-body, .rev-tags, .rev-links {
  border: 1px solid var(--ps-line);
  border-radius: 10px;
  padding: 8px 10px;
  font: inherit;
  font-size: 12.5px;
  background: #fff;
  color: var(--ps-ink);
  outline: none;
  width: 100%;
}
.rev-body { resize: vertical; min-height: 190px; line-height: 1.6; }
.rev-body:focus, .rev-tags:focus, .rev-links:focus { border-color: var(--ps-coral); }
.rev-preview { max-height: 320px; overflow-y: auto; font-size: 12.5px; }
.rev-warn {
  font-size: 11.5px;
  color: #b45309;
  background: #fff7ed;
  border: 1px solid #fed7aa;
  border-radius: 8px;
  padding: 5px 9px;
}
.rev-actions { display: flex; gap: 8px; padding-top: 3px; }
/* R6 画布底部按钮组：存入（主操作）/ 放弃（次要） */
.rev-ok {
  border: none; border-radius: 8px; padding: 6px 14px; font: inherit; font-size: 12.5px;
  font-weight: 600; cursor: pointer; background: var(--ps-coral); color: var(--ps-ink);
}
.rev-ok:hover { background: #ff9a88; }
.rev-ok:disabled { opacity: .55; cursor: default; }
.rev-no {
  border: none; border-radius: 8px; padding: 6px 14px; font: inherit; font-size: 12.5px;
  cursor: pointer; background: var(--ps-canvas); color: var(--ps-muted);
}
.rev-no:hover { color: #b91c1c; }
.rev-no:disabled { opacity: .55; cursor: default; }
.rev-done {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  padding: 20px;
  text-align: center;
}
.rev-done .ok { color: #047857; font-weight: 700; font-size: 14px; }
.rev-done .path { font-size: 12px; color: var(--ps-muted); word-break: break-all; }
.rev-done .row { display: flex; gap: 8px; }
/* D5 结果视图内嵌轨迹区（横向收窄，贴底可滚动） */
.rev-done-steps {
  width: 100%;
  text-align: left;
  max-height: 200px;
  overflow-y: auto;
  border-top: 1px solid var(--ps-line);
  padding-top: 8px;
  margin-top: 4px;
}
/* D5 已取消视图：部分生成内容折叠块 */
.rev-partial {
  border: 1px solid var(--ps-line);
  border-radius: 10px;
  background: #fff;
  padding: 6px 10px;
  font-size: 12.5px;
}
.rev-partial summary {
  cursor: pointer;
  color: var(--ps-muted);
  font-size: 11.5px;
  user-select: none;
}
.rev-partial .rev-preview { margin-top: 6px; max-height: 220px; }

.foot {
  flex: 0 0 auto;
  border-top: 1px solid var(--ps-line);
  padding: 8px 10px 10px;
  background: var(--ps-paper);
}
/* ＋ 弹出层（原 chips 行收纳于此；样式参照原型 .chips-pop） */
.chips-pop { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 8px; }
.chip {
  border: 1px solid var(--ps-line); background: #fff; color: var(--ps-muted);
  border-radius: 999px; padding: 3px 11px; font-size: 12px; cursor: pointer;
}
.chip:hover { border-color: var(--ps-coral-deep); color: var(--ps-coral-deep); }
.chip.add { color: #78898d; }
.chip.custom:hover .x { display: inline; }
.chip .x { display: none; color: #d1d5db; margin-left: 4px; }
.chip .x:hover { color: #dc2626; }

/* 输入行：左侧「＋」弹出层按钮 + 输入框 + 发送 */
.inputrow { display: flex; gap: 8px; align-items: flex-end; }
.plusbtn {
  border: 1px solid var(--ps-line);
  background: #fff;
  color: var(--ps-muted);
  border-radius: 12px;
  width: 38px;
  height: 38px;
  font: inherit;
  font-size: 17px;
  cursor: pointer;
  flex: 0 0 auto;
}
.plusbtn:hover, .plusbtn.on { border-color: var(--ps-coral-deep); color: var(--ps-coral-deep); }
textarea.ps-input {
  flex: 1;
  resize: none;
  overscroll-behavior: contain;
  border: 1px solid var(--ps-line);
  border-radius: 12px;
  padding: 9px 12px;
  font: inherit;
  line-height: 1.5;
  max-height: 120px;
  outline: none;
  background: #fff;
  color: var(--ps-ink);
}
textarea.ps-input:focus { border-color: var(--ps-coral); box-shadow: 0 0 0 3px rgba(255,121,99,.18); }
.sendbtn {
  border: none; border-radius: 12px;
  width: 38px; height: 38px;
  background: var(--ps-coral); color: var(--ps-ink); cursor: pointer;
  display: inline-flex; align-items: center; justify-content: center;
  flex: 0 0 auto;
}
.sendbtn:disabled { background: #e4e6e2; color: #8e9b9d; cursor: default; }
.sendbtn svg { width: 17px; height: 17px; }

/* 流式期间的「停止」按钮 */
.stopbtn {
  border: 1.5px solid var(--ps-ink);
  background: #fff;
  color: var(--ps-ink);
  border-radius: 12px;
  height: 38px;
  padding: 0 14px;
  font: inherit;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: 0 0 auto;
}
.stopbtn svg { width: 13px; height: 13px; }
.stopbtn:hover { background: var(--ps-coral-soft); }

/* 回复不完整徽标（已停止/已截断）：非错误样式 */
.incomplete-badge {
  font-size: 11px;
  border-radius: 999px;
  padding: 2px 10px;
  width: fit-content;
  background: #fff7ed;
  color: #b45309;
  border: 1px solid #fed7aa;
}
.incomplete-badge.truncated {
  background: var(--ps-coral-soft);
  color: var(--ps-coral-deep);
  border-color: #ffc5b9;
}

.cmd-form {
  display: flex; flex-direction: column; gap: 6px;
  padding: 10px; background: var(--ps-canvas); border-radius: 10px; margin-bottom: 8px;
}
.cmd-form input, .cmd-form textarea {
  border: 1px solid var(--ps-line); border-radius: 8px; padding: 6px 10px; font: inherit; font-size: 13px;
  outline: none; background: #fff; color: var(--ps-ink);
}
.cmd-form textarea { min-height: 54px; resize: vertical; }
.cmd-form .row { display: flex; gap: 8px; justify-content: flex-end; }
.minibtn {
  border: none; border-radius: 8px; padding: 5px 14px; font-size: 12.5px; cursor: pointer;
  background: var(--ps-coral); color: var(--ps-ink);
}
.minibtn.ghost { background: var(--ps-canvas); color: var(--ps-muted); }

.msg .actions {
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
  /* D8：复制/编辑/归档徽标默认隐藏，hover 消息时显示 */
  opacity: 0;
  transition: opacity .12s;
}
.msg:hover .actions { opacity: 1; }

/* 用户消息原位编辑（方案b：编辑+重生成） */
.edit-box {
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.edit-box textarea {
  border: 1px solid var(--ps-coral-deep);
  border-radius: 10px;
  padding: 8px 10px;
  font: inherit;
  resize: vertical;
  min-height: 54px;
  background: #fff;
  color: var(--ps-ink);
}
.edit-box .row { display: flex; gap: 8px; justify-content: flex-end; }

/* 编辑丢弃确认弹层（含"不再提醒"） */
.confirm-overlay {
  position: absolute;
  inset: 0;
  z-index: 20;
  background: rgba(24, 48, 58, 0.32);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 18px;
}
.confirm-box {
  background: #fff;
  border-radius: 14px;
  padding: 14px 16px;
  box-shadow: 0 10px 32px rgba(15, 23, 42, 0.25);
  display: flex;
  flex-direction: column;
  gap: 10px;
  font-size: 13px;
  color: var(--ps-ink);
  max-width: 100%;
}
.confirm-box .confirm-text { line-height: 1.65; }
.confirm-box .warn { color: #b4540a; font-weight: 600; }
.confirm-box .row { display: flex; gap: 8px; justify-content: flex-end; }
.confirm-check {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  color: var(--ps-muted);
  cursor: pointer;
}
.savebtn {
  border: 1px solid var(--ps-line); background: #fff; color: var(--ps-muted);
  border-radius: 999px; padding: 2px 10px; font-size: 11.5px; cursor: pointer;
}
.savebtn:hover { border-color: var(--ps-coral-deep); color: var(--ps-coral-deep); }
.savebtn:disabled { opacity: .5; cursor: default; }
.saved { font-size: 11.5px; color: #059669; }

/* R2 消息复制/编辑小图标按钮：无边框透明底、hover 浅底圆形（存入 Obsidian 保留文字按钮 .savebtn） */
.icon-action {
  border: none; background: transparent; color: #94a4a8;
  width: 26px; height: 26px; border-radius: 50%;
  display: inline-flex; align-items: center; justify-content: center;
  cursor: pointer; padding: 0; flex: 0 0 auto;
}
.icon-action:hover { background: rgba(24, 48, 58, 0.08); color: var(--ps-ink); }
.icon-action svg { width: 14px; height: 14px; }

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
.resize-handle:hover { background: rgba(255, 121, 99, 0.22); }

/* U5：GFM 表格（气泡内） */
.bubble.md table { border-collapse: collapse; margin: 6px 0; width: 100%; font-size: 12.5px; }
.bubble.md th, .bubble.md td { border: 1px solid #e5e7eb; padding: 4px 8px; }
.bubble.md th { background: var(--ps-canvas); font-weight: 600; }

.toast {
  /* 屏幕居中显示（fix6：右下角提示易被忽略） */
  position: fixed; left: 50%; top: 42%; transform: translate(-50%, -50%);
  max-width: 76%;
  border-radius: 12px; padding: 14px 22px; font-size: 14px; font-weight: 600;
  box-shadow: 0 10px 36px rgba(15,23,42,.26);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  z-index: 9;
  pointer-events: none;
}
.toast.ok { background: #ecfdf5; color: #047857; border: 1.5px solid #6ee7b7; }
.toast.err { background: #fef2f2; color: #b91c1c; border: 1.5px solid #fca5a5; }

/* 悬浮球：浮窗收起后页面内常驻入口 */
.ball {
  all: unset;
  cursor: grab;
  touch-action: none;
  box-sizing: border-box;
  width: 46px;
  height: 46px;
  border-radius: 14px;
  background: transparent;
  box-shadow: 0 8px 22px rgba(24, 48, 58, 0.28), 0 0 0 2px rgba(255, 248, 240, 0.82);
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: transform .15s;
}
.ball:hover { transform: scale(1.1); }
.ball:active { transform: scale(0.95); }
.ball img { width: 46px; height: 46px; border-radius: 14px; pointer-events: none; }

/* B2 任务卡片（对话流内的系统卡片；样式源自 docs/ui-preview/muse-chat-prototype.html） */
.task-cards {
  display: flex;
  flex-direction: column;
  gap: 10px;
  align-self: stretch;
}
.task-card {
  align-self: stretch; background: #fff; border: 1px solid var(--ps-line);
  border-radius: 12px; padding: 10px 12px; display: flex; flex-direction: column; gap: 7px;
  position: relative;
}
.task-card.ready { border-color: var(--ps-coral); box-shadow: 0 4px 16px rgba(255,121,99,.18); cursor: pointer; }
.task-card.done { border-color: #a7e3c5; }
.task-card.drop { opacity: 0.82; }
.tc-head { display: flex; align-items: center; gap: 8px; }
.tc-icon {
  width: 26px; height: 26px; border-radius: 8px; background: var(--ps-coral-soft);
  color: var(--ps-coral-deep); display: flex; align-items: center; justify-content: center;
  font-size: 12px; flex: 0 0 auto;
}
.task-card.done .tc-icon { background: #ecfdf5; color: #047857; }
.task-card.drop .tc-icon { background: var(--ps-canvas); color: var(--ps-muted); }
.tc-title { flex: 1; min-width: 0; font-size: 13px; font-weight: 600;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.tc-chip { font-size: 11px; border-radius: 999px; padding: 1px 9px; flex: 0 0 auto;
  background: var(--ps-canvas); color: var(--ps-muted); }
.task-card.ready .tc-chip { background: var(--ps-coral); color: var(--ps-ink); font-weight: 700; }
.task-card.done .tc-chip { background: #ecfdf5; color: #047857; }
.tc-stop {
  border: 1px solid var(--ps-line); background: #fff; color: var(--ps-muted);
  font: inherit; font-size: 11px; border-radius: 999px; padding: 1px 9px;
  cursor: pointer; flex: 0 0 auto;
}
.tc-stop:hover { border-color: var(--ps-coral-deep); color: var(--ps-coral-deep); background: var(--ps-coral-soft); }
/* R7 卡片右上角删除按钮（✕） */
.tc-close {
  border: none; background: none; color: #b6c2c5; cursor: pointer;
  width: 22px; height: 22px; border-radius: 6px; padding: 0;
  display: inline-flex; align-items: center; justify-content: center;
  flex: 0 0 auto;
}
.tc-close:hover { background: rgba(220, 38, 38, 0.09); color: #dc2626; }
.tc-close svg { width: 13px; height: 13px; }
.tc-bar { height: 3px; border-radius: 2px; background: var(--ps-canvas); overflow: hidden; }
.tc-bar > i { display: block; height: 100%; width: 0%; background: var(--ps-coral); transition: width .6s ease; }
.tc-stage { font-size: 12px; color: var(--ps-muted); word-break: break-all; }
.tc-stage b { color: var(--ps-coral-deep); }
.task-card.ready .tc-stage { color: var(--ps-coral-deep); font-weight: 600; }
.tc-row { display: flex; align-items: center; gap: 8px; }
/* 审计轨迹（做过什么 + 计划做什么），「轨迹 ▾」展开 */
.tc-toggle {
  align-self: flex-start; border: none; background: none; color: #7d8b8f;
  font: inherit; font-size: 11.5px; cursor: pointer; padding: 0;
  display: inline-flex; align-items: center; gap: 4px;
}
.tc-toggle:hover { color: var(--ps-coral-deep); }
.tc-toggle .chev { transition: transform .15s; font-size: 10px; }
.tc-toggle.open .chev { transform: rotate(180deg); }
.tc-audit { border-left: 2px solid var(--ps-line); margin-left: 4px;
  padding: 2px 0 2px 10px; display: flex; flex-direction: column; gap: 5px; }
.step { font-size: 11.5px; color: var(--ps-ink); line-height: 1.5; position: relative; }
.step .st { color: #9aa7aa; font-size: 10.5px; margin-right: 6px; font-variant-numeric: tabular-nums; }
.step b { font-weight: 600; }
.step.plan { color: #9aa7aa; }
.step.plan b { color: #7d8b8f; font-weight: 500; }

/* B2 悬浮球提醒点：面板收起期间有任务到达待确认 */
.ball { position: relative; }
.ball-dot {
  position: absolute; top: -2px; right: -2px;
  width: 12px; height: 12px; border-radius: 50%;
  background: #ef4444; border: 2px solid #fff8f0;
  pointer-events: none;
}

/* B3 画布提示行（写入/放弃回到对话完成）；E3：独立块不遮标题（超长整体换行） */
.rev-hint {
  font-size: 12px;
  color: var(--ps-coral-deep);
  background: var(--ps-coral-soft);
  border-radius: 8px;
  padding: 6px 10px;
  line-height: 1.55;
  flex: 0 0 auto;
  word-break: break-word;
  white-space: normal;
}
.rev-hint.err { color: #b91c1c; background: #fef2f2; border: 1px solid #fecaca; }

/* E8 任务动效：有运行中任务时任务 Tab 徽标与悬浮球红点呼吸脉动（opacity/scale 微动效，
   2s 循环）；仅待确认（无运行中）时静态。prefers-reduced-motion 下降级为静态。 */
.tab .badge.pulse { animation: ps-badge-pulse 2s ease-in-out infinite; }
.ball-dot.pulse { animation: ps-dot-pulse 2s ease-in-out infinite; }
@keyframes ps-badge-pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.55; transform: scale(1.18); }
}
@keyframes ps-dot-pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.5; transform: scale(1.25); }
}

button:focus-visible, input:focus-visible {
  outline: 2px solid var(--ps-coral);
  outline-offset: 2px;
}
@media (prefers-reduced-motion: reduce) {
  .ball, .iconbtn { transition: none; }
  .cursor { animation: none; }
  /* E8：呼吸脉动降级为静态 */
  .tab .badge.pulse, .ball-dot.pulse { animation: none; }
}

::-webkit-scrollbar { width: 8px; height: 8px; }
::-webkit-scrollbar-thumb { background: #d6dae4; border-radius: 4px; }
::-webkit-scrollbar-thumb:hover { background: #bfc5d4; }
::-webkit-scrollbar-track { background: transparent; }
`;
