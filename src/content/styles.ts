// 浮窗 Shadow DOM 内样式（隔离，不污染页面）
export const FLOAT_CSS = `
:host {
  all: initial;
  position: fixed;
  z-index: 2147483647;
  font-family: "Segoe UI", "Microsoft YaHei", system-ui, -apple-system, sans-serif;
}
* { box-sizing: border-box; margin: 0; padding: 0; }
:host([data-hidden]) { display: none; }

.panel {
  position: relative;
  width: 400px;
  height: min(620px, calc(100vh - 40px));
  background: #ffffff;
  border-radius: 16px;
  box-shadow: 0 12px 48px rgba(15, 23, 42, 0.22), 0 0 0 1px rgba(15, 23, 42, 0.06);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  color: #1f2430;
  font-size: 14px;
  line-height: 1.6;
}

.header {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 14px;
  background: linear-gradient(135deg, #4f46e5 0%, #6d64f0 100%);
  color: #fff;
  flex: 0 0 auto;
}
.header .logo { width: 22px; height: 22px; border-radius: 6px; }
.header .title { font-weight: 700; font-size: 15px; flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; letter-spacing: 0.5px; }
.iconbtn {
  border: none;
  background: rgba(255,255,255,0.14);
  color: #fff;
  border-radius: 8px;
  width: 28px; height: 28px;
  cursor: pointer;
  display: inline-flex; align-items: center; justify-content: center;
  transition: background .15s;
}
.iconbtn:hover { background: rgba(255,255,255,0.28); }
.iconbtn svg { width: 15px; height: 15px; }
.iconbtn.accent { background: #fff; color: #4f46e5; }
.iconbtn.accent:hover { background: #eef2ff; }

.session-bar {
  display: flex; align-items: center; gap: 6px;
  padding: 7px 12px;
  border-bottom: 1px solid #eef0f4;
  font-size: 12.5px;
  color: #6b7280;
  flex: 0 0 auto;
  min-width: 0;
}
.session-bar .name {
  flex: 1; min-width: 0;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  cursor: pointer;
}
.session-bar .name:hover { color: #4f46e5; }

.messages {
  flex: 1;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 14px 14px 8px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  background: #f8f9fc;
}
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
  background: #4f46e5;
  color: #fff;
  border-bottom-right-radius: 4px;
}
.msg.ai .bubble {
  background: #fff;
  border: 1px solid #e8eaf1;
  border-bottom-left-radius: 4px;
  width: 100%;
}
.bubble.md p { margin: 0 0 6px; }
.bubble.md p:last-child { margin-bottom: 0; }
.bubble.md h1,.bubble.md h2,.bubble.md h3,.bubble.md h4 { margin: 8px 0 4px; font-size: 1.02em; }
.bubble.md h1 { font-size: 1.15em; } .bubble.md h2 { font-size: 1.1em; }
.bubble.md ul,.bubble.md ol { margin: 4px 0 6px; padding-left: 20px; }
.bubble.md pre {
  background: #f4f4f7; border-radius: 8px; padding: 8px 10px;
  overflow-x: auto; margin: 6px 0; font-size: 12.5px;
}
.bubble.md code { background: #f0f1f6; border-radius: 4px; padding: 1px 5px; font-size: 12.5px; }
.bubble.md pre code { background: none; padding: 0; }
.bubble.md blockquote { border-left: 3px solid #c7d2fe; padding-left: 10px; color: #555; margin: 6px 0; }
.bubble.md a { color: #4f46e5; }
.bubble.md hr { border: none; border-top: 1px solid #e5e7eb; margin: 8px 0; }

.stamp-chip {
  font-size: 11.5px;
  color: #818cf8;
  background: #eef2ff;
  border-radius: 999px;
  padding: 2px 10px;
  max-width: 100%;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.msg .meta { font-size: 10.5px; color: #b0b6c3; }
.error-bubble {
  background: #fef2f2 !important;
  border: 1px solid #fecaca !important;
  color: #b91c1c !important;
}
.cursor {
  display: inline-block; width: 7px; height: 15px;
  background: #4f46e5; vertical-align: -2px; margin-left: 2px;
  animation: psblink 1s steps(2) infinite; border-radius: 1px;
}
@keyframes psblink { 0%{opacity:1} 50%{opacity:0} 100%{opacity:1} }

.empty {
  flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center;
  color: #9ca3af; gap: 8px; padding: 20px; text-align: center;
}
.empty .big { font-size: 34px; }

.drawer {
  position: absolute; inset: 0;
  background: #fff;
  display: flex; flex-direction: column;
  z-index: 5;
}
.drawer .drawer-head {
  display: flex; align-items: center; gap: 8px; padding: 12px 14px;
  border-bottom: 1px solid #eef0f4; font-weight: 700;
}
.drawer .drawer-head .sp { flex: 1; }
.session-list { flex: 1; overflow-y: auto; padding: 8px; overscroll-behavior: contain; }
.session-item {
  display: flex; align-items: center; gap: 8px;
  padding: 9px 10px; border-radius: 10px; cursor: pointer;
}
.session-item:hover { background: #f4f5fa; }
.session-item.active { background: #eef2ff; }
.session-item .info { flex: 1; min-width: 0; }
.session-item .t {
  font-size: 13px; color: #1f2430;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.session-item .d { font-size: 11px; color: #9ca3af; }
.session-item .del {
  border: none; background: none; color: #c2c7d1; cursor: pointer; font-size: 15px;
  visibility: hidden; padding: 4px;
}
.session-item:hover .del { visibility: visible; }
.session-item .del:hover { color: #dc2626; }

.foot {
  flex: 0 0 auto;
  border-top: 1px solid #eef0f4;
  padding: 8px 10px 10px;
  background: #fff;
}
.chips { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 8px; }
.chip {
  border: 1px solid #e0e2ec; background: #fff; color: #4b5563;
  border-radius: 999px; padding: 3px 11px; font-size: 12px; cursor: pointer;
}
.chip:hover { border-color: #4f46e5; color: #4f46e5; }
.chip.add { color: #9ca3af; }
.chip.custom:hover .x { display: inline; }
.chip .x { display: none; color: #d1d5db; margin-left: 4px; }
.chip .x:hover { color: #dc2626; }

.inputrow { display: flex; gap: 8px; align-items: flex-end; }
textarea.ps-input {
  flex: 1;
  resize: none;
  overscroll-behavior: contain;
  border: 1px solid #e0e2ec;
  border-radius: 12px;
  padding: 9px 12px;
  font: inherit;
  line-height: 1.5;
  max-height: 120px;
  outline: none;
  background: #fff;
  color: #1f2430;
}
textarea.ps-input:focus { border-color: #4f46e5; box-shadow: 0 0 0 3px rgba(79,70,229,.12); }
.sendbtn {
  border: none; border-radius: 12px;
  width: 38px; height: 38px;
  background: #4f46e5; color: #fff; cursor: pointer;
  display: inline-flex; align-items: center; justify-content: center;
  flex: 0 0 auto;
}
.sendbtn:disabled { background: #c7cdf9; cursor: default; }
.sendbtn svg { width: 17px; height: 17px; }

.cmd-form {
  display: flex; flex-direction: column; gap: 6px;
  padding: 10px; background: #f8f9fc; border-radius: 10px; margin-bottom: 8px;
}
.cmd-form input, .cmd-form textarea {
  border: 1px solid #e0e2ec; border-radius: 8px; padding: 6px 10px; font: inherit; font-size: 13px;
  outline: none; background: #fff; color: #1f2430;
}
.cmd-form textarea { min-height: 54px; resize: vertical; }
.cmd-form .row { display: flex; gap: 8px; justify-content: flex-end; }
.minibtn {
  border: none; border-radius: 8px; padding: 5px 14px; font-size: 12.5px; cursor: pointer;
  background: #4f46e5; color: #fff;
}
.minibtn.ghost { background: #eef0f6; color: #4b5563; }

.msg .actions {
  display: flex; align-items: center; gap: 8px;
  opacity: 0; transition: opacity .15s;
}
.msg:hover .actions { opacity: 1; }
.savebtn {
  border: 1px solid #e0e2ec; background: #fff; color: #6b7280;
  border-radius: 999px; padding: 2px 10px; font-size: 11.5px; cursor: pointer;
}
.savebtn:hover { border-color: #4f46e5; color: #4f46e5; }
.savebtn:disabled { opacity: .5; cursor: default; }
.saved { font-size: 11.5px; color: #059669; }

.toast {
  position: fixed; left: 50%; bottom: 90px; transform: translateX(-50%);
  max-width: 88%;
  border-radius: 10px; padding: 8px 14px; font-size: 12.5px;
  box-shadow: 0 4px 18px rgba(15,23,42,.18);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  z-index: 9;
}
.toast.ok { background: #ecfdf5; color: #047857; border: 1px solid #a7f3d0; }
.toast.err { background: #fef2f2; color: #b91c1c; border: 1px solid #fecaca; }

/* 悬浮球：浮窗收起后页面内常驻入口 */
.ball {
  all: unset;
  cursor: grab;
  touch-action: none;
  box-sizing: border-box;
  width: 46px;
  height: 46px;
  border-radius: 50%;
  background: linear-gradient(135deg, #4f46e5 0%, #6d64f0 100%);
  box-shadow: 0 4px 16px rgba(79, 70, 229, 0.45), 0 0 0 2px rgba(255, 255, 255, 0.55);
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: transform .15s;
}
.ball:hover { transform: scale(1.1); }
.ball:active { transform: scale(0.95); }
.ball img { width: 30px; height: 30px; border-radius: 50%; pointer-events: none; }

.bili-pill {
  all: unset;
  box-sizing: border-box;
  position: fixed;
  right: 20px;
  bottom: 84px;
  z-index: 2147483647;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  background: linear-gradient(135deg, #4f46e5 0%, #6d64f0 100%);
  color: #fff;
  font: 600 13px/1 "Segoe UI", "Microsoft YaHei", system-ui, sans-serif;
  border-radius: 999px;
  padding: 9px 16px;
  cursor: pointer;
  box-shadow: 0 4px 16px rgba(79, 70, 229, 0.4), 0 0 0 2px rgba(255, 255, 255, 0.5);
  transition: transform .15s, box-shadow .15s;
}
.bili-pill:hover { transform: translateY(-1px); box-shadow: 0 6px 20px rgba(79, 70, 229, 0.5), 0 0 0 2px rgba(255,255,255,0.6); }
.bili-pill:active { transform: translateY(0) scale(0.97); }
/* 面板展开时：胶囊贴面板正下方右对齐（宿主是面板左上角定位点，宽 0 高 0，
   面板向右下 400×min(620px,100vh-40px) 展开；胶囊绝对定位于宿主坐标系） */
.bili-pill.pinned {
  position: absolute;
  top: min(calc(min(620px, 100vh - 40px) + 12px), calc(100vh - 56px));
  left: calc(400px - 145px);
  right: auto;
  bottom: auto;
}

/* B 站视频页浮窗内的转笔记按钮 */
.bili-convert {
  border: none;
  background: rgba(255, 255, 255, 0.92);
  color: #4f46e5;
  font: inherit;
  font-size: 12px;
  font-weight: 700;
  border-radius: 999px;
  padding: 4px 11px;
  cursor: pointer;
  flex-shrink: 0;
}
.bili-convert:hover { background: #fff; }

::-webkit-scrollbar { width: 8px; height: 8px; }
::-webkit-scrollbar-thumb { background: #d6dae4; border-radius: 4px; }
::-webkit-scrollbar-thumb:hover { background: #bfc5d4; }
::-webkit-scrollbar-track { background: transparent; }
`;
