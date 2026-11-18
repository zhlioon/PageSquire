(() => {
 'use strict';
 const api=window.PageSquireDemoSettings,$=s=>document.querySelector(s),$$=s=>[...document.querySelectorAll(s)];
 const esc=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 let draft=api.value,snapshot=JSON.stringify(draft),active='model',recording=null,recordError='',toastTimer;
 const verification={llm:{phase:'idle',signature:''},rest:{phase:'idle',signature:''}};
 const categories=[['model','AI 模型'],['obsidian','Obsidian'],['notes','笔记与归档'],['conversation','对话与通知'],['shortcuts','快捷键']];
 const fieldGroups={llmBaseUrl:'model',llmApiKey:'model',llmModel:'model',restPort:'obsidian',restApiKey:'obsidian',obsidianVaultName:'obsidian',noteDir:'notes',tagRulesPath:'notes',previewBeforeWrite:'notes',archiveRawSubtitle:'notes',transcribePromptOverride:'notes',sessionRetentionDays:'conversation',autoExpand:'conversation',sessionPerTab:'conversation',taskNotifications:'conversation',panelShortcuts:'shortcuts'};
 function field(key,label,hint='',type='text'){
  const input=type==='textarea'?`<textarea id="setting-${key}" data-setting="${key}" spellcheck="false">${esc(draft[key])}</textarea>`:`<input id="setting-${key}" data-setting="${key}" type="${type}" value="${esc(draft[key])}" ${type==='password'?'autocomplete="off"':type==='number'?'inputmode="numeric"':''}>`;
  return `<div class="field"><label for="setting-${key}">${label}</label>${type==='password'?'<div class="input-with-action">'+input+'<button type="button" data-reveal="'+key+'" aria-label="显示'+label+'">显示</button></div>':input}${hint?'<p>'+hint+'</p>':''}<div class="field-error" id="error-${key}" role="status"></div></div>`;
 }
 function toggle(key,label,desc){return `<div class="toggle-row"><div><label for="setting-${key}">${label}</label><p>${desc}</p></div><input class="toggle" id="setting-${key}" data-setting="${key}" type="checkbox" role="switch" ${draft[key]?'checked':''}></div>`;}
 const title=(name,desc,test='')=>`<div class="section-title"><div><h1>${name}</h1><p>${desc}</p></div>${test?'<span class="verification" id="verify-'+test+'">尚未测试</span>':''}</div>`;
 function render(){
  $('#settings-navigation').innerHTML=categories.map(([id,label])=>`<button type="button" data-category="${id}" aria-current="${id===active?'page':'false'}">${label}</button>`).join('');
  $('#settings-sections').innerHTML=`
  <section class="settings-section" id="section-model" aria-label="AI 模型设置">${title('AI 模型','配置回答问题与整理笔记所使用的模型服务。','llm')}
   ${field('llmBaseUrl','Base URL','OpenAI 兼容接口地址。')}
   <div class="fields-row">${field('llmApiKey','模型 API Key','用于向你配置的模型服务鉴权。','password')}${field('llmModel','模型名','浮窗只展示正式回答。')}</div>
   <div class="test-line"><button class="button secondary" type="button" data-test="llm">测试模型连接</button><span class="test-result" id="test-result-llm" role="status"></span></div>
   <details class="info-section"><summary>数据发送范围</summary><ul><li>网页问答会将页面标题、地址、正文摘录或选区，以及本次会话的对话历史，发送给配置的模型服务。</li><li>视频笔记会使用视频标题与字幕；归档、打标会使用相关正文及规则文件内容。</li><li>API Key 用于向配置的服务鉴权。笔记写入通过本机 Obsidian Local REST API。</li></ul></details>
   <p class="section-note">配置 AI 后即可使用问答。需要保存笔记时，再连接 Obsidian。</p>
  </section>
  <section class="settings-section" id="section-obsidian" aria-label="Obsidian 设置" hidden>${title('Obsidian','通过本机 Local REST API 连接知识库。','rest')}
   <div class="fields-row port-key">${field('restPort','端口','默认 27123。','number')}${field('restApiKey','Local REST API Key','填写插件设置中的密钥。','password')}</div>
   <div class="test-line"><button class="button secondary" type="button" data-test="rest">测试知识库连接</button><span class="test-result" id="test-result-rest" role="status"></span></div>
   ${field('obsidianVaultName','Vault 名称','选填。填写后可直达笔记；留空时「打开笔记」会复制路径。')}
   <details class="info-section" id="rest-guide"><summary>连接前需要准备什么？</summary><ol><li>在 Obsidian 的社区插件中安装并启用 Local REST API。</li><li>在插件设置中确认本地端口，将对应 API Key 填入上方。</li><li>保持 Obsidian 打开，再测试连接。</li></ol><p>本原型仅模拟成功、无法连接和密钥无效三种状态，不访问真实知识库。</p></details>
  </section>
  <section class="settings-section" id="section-notes" aria-label="笔记与归档设置" hidden>${title('笔记与归档','确定笔记写到哪里，以及如何整理和确认。')}
   ${field('noteDir','笔记目标目录','知识库内的相对路径，例如 11_Generate/。')}
   ${field('tagRulesPath','打标规则文件路径','选填。留空时跳过打标；填写后按知识库内的规则文件生成标签与双链。')}
   ${toggle('previewBeforeWrite','写入前预览确认','视频转写等笔记任务完成后，先预览和编辑草稿，再确认写入。')}
   ${toggle('archiveRawSubtitle','同时归档原始字幕','视频转笔记时，将原始字幕作为附属文件保存在 .ps-raw/ 目录。')}
   <details class="info-section"><summary>自定义转写提示词</summary><p>留空使用内置规则。需要调整字幕转书面笔记的风格时，在这里填写完整提示词。</p>${field('transcribePromptOverride','转写提示词覆盖','','textarea')}</details>
  </section>
  <section class="settings-section" id="section-conversation" aria-label="对话与通知设置" hidden>${title('对话与通知','按你的浏览习惯，决定会话与提示怎样出现。')}
   ${toggle('sessionPerTab','新标签页使用独立会话','开启后新标签页从空会话开始；同一标签页刷新或站内跳转继续原会话。也可手动接续最近会话。关闭则共享当前会话。')}
   ${toggle('autoExpand','切换页面后自动展开','默认关闭。关闭时由你主动唤出，减少对浏览的打扰。')}
   ${toggle('taskNotifications','任务系统通知','提醒草稿就绪、写入完成、失败或等待连接。关闭时仍通过浮窗入口和任务状态提示。')}
   <div class="spaced-field">${field('sessionRetentionDays','会话自动清理天数','1–365 天。','number')}</div>
  </section>
  <section class="settings-section" id="section-shortcuts" aria-label="快捷键设置" hidden>${title('快捷键','浮窗内操作与浏览器级唤出分别管理。')}
   <p class="shortcuts-info">浮窗快捷键只在浮窗内生效。点击键位后录入组合键，按 Esc 取消录入。</p><div id="shortcut-list"></div>
   <div class="shortcut-tools"><button type="button" class="button secondary" id="reset-shortcuts">全部恢复默认</button><span>修改后点击底部「保存设置」。恢复默认可重新启用 Esc。</span></div>
   <div class="browser-shortcuts"><h2>浏览器级快捷键</h2><p class="shortcuts-info">任何页面均可使用，由浏览器统一管理。</p>${api.commands.map(([label,key])=>'<div class="browser-command"><span>'+label+'</span><kbd>'+key+'</kbd></div>').join('')}<button class="button secondary" type="button" id="browser-shortcuts-help" style="margin-top:17px">浏览器快捷键设置入口</button><div class="browser-help" id="browser-help" hidden>在浏览器地址栏打开对应地址，可修改这些快捷键。<div><code>edge://extensions/shortcuts</code><button type="button" class="small-action" data-copy-address="edge://extensions/shortcuts">复制</button></div><div><code>chrome://extensions/shortcuts</code><button type="button" class="small-action" data-copy-address="chrome://extensions/shortcuts">复制</button></div></div></div>
  </section>`;
  showCategory(active);renderShortcuts();updateDirty();updateVerification('llm');updateVerification('rest');
 }
 function showCategory(id){active=id;recording=null;$$('[data-category]').forEach(b=>b.setAttribute('aria-current',b.dataset.category===id?'page':'false'));categories.forEach(([key])=>$('#section-'+key).hidden=key!==id);renderShortcuts();window.scrollTo({top:0,behavior:'instant'});}
 function renderShortcuts(){if(!$('#shortcut-list'))return;$('#shortcut-list').innerHTML=api.meta.map(([id,label,desc])=>{const key=draft.panelShortcuts[id]===undefined?api.shortcuts[id]:draft.panelShortcuts[id];return `<div class="shortcut-row"><div class="shortcut-info"><b>${label}</b><p>${desc}</p>${recording===id&&recordError?'<span class="shortcut-error" role="alert">'+esc(recordError)+'</span>':''}</div><button type="button" class="key-button ${recording===id?'recording':''}" data-record="${id}" aria-label="录入${label}快捷键">${recording===id?'按下新组合键…':esc(key||'已禁用')}</button><button type="button" class="small-action" data-reset-key="${id}" aria-label="恢复${label}默认快捷键">恢复</button><button type="button" class="small-action" data-disable-key="${id}" aria-label="禁用${label}快捷键">禁用</button></div>`;}).join('');}
 function dirty(){return JSON.stringify(draft)!==snapshot;}
 function updateDirty(){$('#dirty-status').textContent=dirty()?'有未保存的修改':'没有未保存的修改';$('#dirty-status').className=dirty()?'dirty':'';$('#save-settings').disabled=!dirty();$('#undo-settings').disabled=!dirty();$('#save-status-top').textContent=dirty()?'待保存':'演示配置';}
 function signature(kind){return kind==='llm'?[draft.llmBaseUrl,draft.llmModel,draft.llmApiKey].join('|'):[draft.restPort,draft.restApiKey].join('|');}
 function updateVerification(kind){const state=verification[kind],stale=state.signature&&state.signature!==signature(kind),el=$('#verify-'+kind),result=$('#test-result-'+kind);const text=stale?'配置已修改，待重新测试':state.phase==='testing'?'测试中…':state.phase==='ok'?'连接正常 · 演示':state.phase==='fail'?'连接失败 · 演示':'尚未测试';el.textContent=text;el.className='verification '+(stale?'stale':state.phase==='ok'?'ok':state.phase==='fail'?'fail':'');result.textContent=stale?'配置变更后请重新测试。':state.message||'';result.className='test-result '+(stale?'stale':state.phase==='fail'?'fail':'');}
 function toast(text){clearTimeout(toastTimer);$('#settings-toast').textContent=text;$('#settings-toast').hidden=false;toastTimer=setTimeout(()=>$('#settings-toast').hidden=true,2500);}
 function showErrors(){let first=null;$$('[data-setting]').forEach(el=>{el.removeAttribute('aria-invalid');const out=$('#error-'+el.dataset.setting);if(out)out.textContent='';});const errors={};try{const u=new URL(draft.llmBaseUrl);if(!['http:','https:'].includes(u.protocol))throw Error();}catch{errors.llmBaseUrl='请输入有效的 http(s) 接口地址。';}if(!draft.llmModel.trim())errors.llmModel='请输入模型名。';if(!Number.isInteger(draft.restPort)||draft.restPort<1||draft.restPort>65535)errors.restPort='端口范围为 1–65535。';if(!Number.isInteger(draft.sessionRetentionDays)||draft.sessionRetentionDays<1||draft.sessionRetentionDays>365)errors.sessionRetentionDays='请填写 1–365 的整数。';for(const [key,message]of Object.entries(errors)){const el=$('#setting-'+key);el.setAttribute('aria-invalid','true');$('#error-'+key).textContent=message;if(!first)first=key;}if(first){showCategory(fieldGroups[first]);$('#setting-'+first).focus();return false;}return true;}
 function testConnection(kind){const state=verification[kind];if(state.phase==='testing')return;state.signature=signature(kind);state.phase='testing';state.message='';const b=$('[data-test='+kind+']');b.disabled=true;updateVerification(kind);const captured=state.signature;setTimeout(()=>{if(signature(kind)!==captured){state.phase='idle';state.message='';b.disabled=false;updateVerification(kind);return;}const key=kind==='llm'?draft.llmApiKey:draft.restApiKey,mode=$('#connection-demo').value;state.phase=key.trim()&&mode==='success'?'ok':'fail';state.message=!key.trim()?'请先填写 API Key。':mode==='unreachable'?'无法连接服务（演示），请核对地址与服务状态。':mode==='unauthorized'?'密钥无效（演示），请核对 API Key。':'测试成功，本次结果为演示。';if(kind==='rest'&&mode==='unreachable')$('#rest-guide').open=true;b.disabled=false;updateVerification(kind);},650);}
 function save(){recording=null;if(!showErrors())return;api.save(draft);snapshot=JSON.stringify(draft);updateDirty();$('#save-status-top').textContent='刚刚保存 · 本次演示';toast('设置已保存到本次演示');}
 document.addEventListener('input',e=>{const key=e.target.dataset.setting;if(!key)return;draft[key]=e.target.type==='checkbox'?e.target.checked:e.target.type==='number'?Number(e.target.value):e.target.value;updateDirty();if(['llmBaseUrl','llmApiKey','llmModel'].includes(key))updateVerification('llm');if(['restPort','restApiKey'].includes(key))updateVerification('rest');});
 document.addEventListener('click',async e=>{const b=e.target.closest('button');if(!b)return;if(b.dataset.category){showCategory(b.dataset.category);return;}if(b.dataset.reveal){const input=$('#setting-'+b.dataset.reveal);input.type=input.type==='password'?'text':'password';b.textContent=input.type==='password'?'显示':'隐藏';b.setAttribute('aria-label',b.textContent+'密钥');return;}if(b.dataset.test){testConnection(b.dataset.test);return;}if(b.dataset.record){recording=recording===b.dataset.record?null:b.dataset.record;recordError='';renderShortcuts();$('[data-record='+b.dataset.record+']').focus();return;}if(b.dataset.resetKey){delete draft.panelShortcuts[b.dataset.resetKey];recording=null;renderShortcuts();updateDirty();return;}if(b.dataset.disableKey){draft.panelShortcuts[b.dataset.disableKey]='';recording=null;renderShortcuts();updateDirty();return;}if(b.dataset.copyAddress){try{await navigator.clipboard.writeText(b.dataset.copyAddress);toast('设置地址已复制');}catch{toast('请手动复制上方地址');}return;}if(b.id==='reset-shortcuts'){draft.panelShortcuts={};recording=null;renderShortcuts();updateDirty();}if(b.id==='browser-shortcuts-help')$('#browser-help').hidden=!$('#browser-help').hidden;if(b.id==='save-settings')save();if(b.id==='undo-settings'){draft=JSON.parse(snapshot);render();toast('已撤销未保存的修改');}});
 document.addEventListener('keydown',e=>{if(!recording)return;e.preventDefault();e.stopImmediatePropagation();if(e.key==='Escape'){recording=null;recordError='';renderShortcuts();return;}const combo=api.formatCombo(e);if(!combo)return;const err=api.validateCombo(combo,draft.panelShortcuts,recording);if(err){recordError=err;renderShortcuts();return;}const id=recording;draft.panelShortcuts[id]=combo;recording=null;recordError='';renderShortcuts();$('[data-record='+id+']').focus();updateDirty();},true);
 document.addEventListener('pointerdown',e=>{if(recording&&!e.target.closest('[data-record],.shortcut-error')){recording=null;renderShortcuts();}});
 $('#settings-form').addEventListener('submit',e=>{e.preventDefault();save();});
 window.addEventListener('beforeunload',e=>{if(dirty()){e.preventDefault();e.returnValue='';}});
 api.subscribe(next=>{if(!dirty()){draft=next;snapshot=JSON.stringify(draft);render();}});
 render();
})();
