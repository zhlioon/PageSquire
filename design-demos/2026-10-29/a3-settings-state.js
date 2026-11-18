(() => {
 'use strict';
 const defaults={llmBaseUrl:'https://open.bigmodel.cn/api/paas/v4',llmApiKey:'demo-model-key',llmModel:'glm-5.3-flash',restPort:27123,restApiKey:'demo-rest-key',noteDir:'11_Generate/',tagRulesPath:'',obsidianVaultName:'',previewBeforeWrite:true,taskNotifications:false,archiveRawSubtitle:false,transcribePromptOverride:'',sessionRetentionDays:30,autoExpand:false,sessionPerTab:true,panelShortcuts:{}};
 const shortcuts={stopOrCollapse:'Escape',newChat:'Alt+N',copyLastReply:'Alt+C',historyDrawer:'Alt+H',sourcesPanel:'Alt+R'};
 const meta=[['stopOrCollapse','停止 / 收起','生成中先停止，再逐层关闭，最后收起。'],['newChat','新对话','开始新的对话并聚焦输入框。'],['copyLastReply','复制最后一条回复','复制最近一条 AI 回答。'],['historyDrawer','历史会话','查看并接续历史会话。'],['sourcesPanel','引用页面','查看本次对话的参考资料。']];
 const commands=[['呼出 / 收起书童','Alt+Shift+S'],['呼出并开新对话','Alt+Shift+Q'],['当前视频转笔记','Alt+Shift+N'],['打开任务中心','Alt+Shift+T']];
 let value=structuredClone(defaults),changed=false;const listeners=new Set(),id=crypto.randomUUID();
 let channel=null;try{if(typeof BroadcastChannel!=='undefined')channel=new BroadcastChannel('pagesquire-a3-demo-settings');}catch{/* File-mode demos still work within each page. */}
 const notify=()=>listeners.forEach(fn=>fn(structuredClone(value)));
 channel?.addEventListener('message',e=>{const m=e.data;if(m?.sender===id)return;if(m?.type==='request'&&changed)channel.postMessage({type:'state',sender:id,value});if(m?.type==='state'&&m.value){value={...structuredClone(defaults),...m.value};changed=true;notify();}});
 channel?.postMessage({type:'request',sender:id});
 function formatCombo(e){if(['Control','Alt','Shift','Meta','Dead'].includes(e.key))return null;return [e.ctrlKey?'Ctrl':null,e.altKey?'Alt':null,e.shiftKey?'Shift':null,e.metaKey?'Meta':null,e.key.length===1?e.key.toUpperCase():e.key].filter(Boolean).join('+');}
 function validateCombo(combo,mapping={},action=''){
  const parts=combo.split('+'),key=parts.at(-1),mods=parts.slice(0,-1);
  if(!mods.length&&!/^(Escape|F([1-9]|1[0-2])|Arrow\w+|Backspace|Delete|Home|End|PageUp|PageDown|Insert)$/.test(key))return '字符键需要搭配 Ctrl 或 Alt，避免影响正常输入。';
  if(mods.length===1&&mods[0]==='Shift'&&key.length===1)return '请再加 Ctrl 或 Alt，避免拦截大写输入。';
  if(mods.includes('Meta'))return 'Win / ⌘ 组合由系统处理，请换一个组合。';
  if(['Ctrl+N','Ctrl+T','Ctrl+W','Ctrl+Shift+N','Ctrl+Shift+T','Ctrl+Shift+W'].includes(combo))return '这是浏览器保留键，请换一个组合。';
  if(commands.some(([,key])=>key===combo))return '与浏览器级快捷键重复，请换一个组合。';
  if(Object.keys(shortcuts).some(k=>k!==action&&(mapping[k]===undefined?shortcuts[k]:mapping[k])===combo))return '与另一项浮窗快捷键重复，请换一个组合。';
  return null;
 }
 window.PageSquireDemoSettings={defaults,shortcuts,meta,commands,formatCombo,validateCombo,get value(){return structuredClone(value);},save(next){value=structuredClone(next);changed=true;notify();channel?.postMessage({type:'state',sender:id,value});},subscribe(fn){listeners.add(fn);return()=>listeners.delete(fn);}};
})();
