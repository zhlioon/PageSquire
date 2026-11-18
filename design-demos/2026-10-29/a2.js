(() => {
 'use strict';
 const $=s=>document.querySelector(s), $$=s=>[...document.querySelectorAll(s)];
 const paths={plus:'M12 5v14M5 12h14',chevron:'m9 5 7 7-7 7',down:'m6 9 6 6 6-6',up:'M12 19V5m-6 6 6-6 6 6',minus:'M5 12h14',history:'M3 11a9 9 0 1 1 2.5 6.2M3 4v7h7M12 7v5l3 2',close:'m6 6 12 12M18 6 6 18',back:'m12 5-7 7 7 7M5 12h14',copy:'M9 9h11v11H9zM5 15H3V3h12v2',save:'M5 3h14v18l-7-4-7 4z',check:'m5 12 4 4L19 6',source:'M10 13a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-3 3M14 11a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l3-3',video:'m10 8 6 4-6 4zM3 5h18v14H3z',article:'M6 3h12v18H6zM9 7h6M9 11h6M9 15h4',message:'M21 15a4 4 0 0 1-4 4H7l-4 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4z',tasks:'M9 3h6v4H9zM6 5H4v16h16V5h-2M8 12l2 2 5-5M8 18h8',settings:'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8M9 3h6l1 3 3 1 2 5-2 5-3 1-1 3H9l-1-3-3-1-2-5 2-5 3-1z',pin:'m16 3 5 5-5 3-2 5-3-3-6 6M4 20l3-3M8 5l3-2 5 5-2 3-6-6z',palette:'M12 3a9 9 0 1 0 0 18h1a2 2 0 0 0 1-4 2 2 0 0 1 1-4h3a3 3 0 0 0 3-3 9 9 0 0 0-9-7M7 10h.01M10 6h.01M15 6h.01M18 9h.01',arrow:'M5 12h14m-5-5 5 5-5 5',refresh:'M20 7v5h-5M4 17v-5h5M6 7a7 7 0 0 1 11-2l3 3M4 16l3 3a7 7 0 0 0 11-2',edit:'m16 3 5 5-12 12-6 1 1-6L16 3zM14 5l5 5',folder:'M3 6h7l2 3h9v11H3V6z',alert:'M12 3 2 21h20L12 3zM12 9v5M12 17h.01',stop:'M6 6h12v12H6z',clock:'M12 8v4l3 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0'};
 const icon=(name,extra='')=>`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" ${extra}><path d="${paths[name]||paths.message}"/></svg>`;
 const esc=value=>String(value).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 const logo=$('#brand-symbol').innerHTML;
 const scenes={video:{label:'视频',title:'显示器选购',full:'显示器选购：刷新率、响应时间与拖影',source:'视频字幕',quote:'刷新率决定每秒能显示多少幅画面，响应时间决定像素能多快完成颜色变化。如果像素响应速度跟不上，上一帧的残影就可能留到下一帧。'},article:{label:'文章',title:'刷新率与拖影',full:'刷新率高，为什么仍然会拖影？',source:'文章正文',quote:'刷新率和响应时间是两个不同维度。144Hz 显示器约每隔 6.94ms 更新一帧；实际像素转换若慢于这个间隔，仍可能出现拖影。'},general:{label:'普通问答',title:'随便问问',full:'与好奇心，待在一起。',source:'不引用当前页面',quote:''}};
 const mainAnswer='刷新率看的是「一秒更新几次」，响应时间看的是「像素变色有多快」。\n\n刷新率，单位是 Hz。144Hz 表示屏幕每秒更新 144 次，也就是每隔约 6.94ms 显示一帧。\n\n响应时间，通常用 ms 表示。它描述像素从一种颜色切换到另一种颜色所需的时间。\n\n所以，高刷新率也可能有拖影。如果像素来不及完成变化，上一帧就会留下痕迹。';
 let scene='video',sessionPerTab=true,quiet=true,includeSource=true,collapsed=false,activeLayer='',restoreFocus=null,toastTimer,streamTimer=null,isComposing=false,forceBottom=true,lastActive='s0',noteMode='preview',menuOpen=false,demoPosition=222,subtitleDraftId=null;
 let sessions=[{id:'s0',title:'显示器选购',scene:'video',sources:['video'],messages:[{role:'user',text:'刷新率和响应时间，到底有什么区别？',position:222},{role:'assistant',text:mainAnswer,rich:true,source:'视频字幕'}],time:'刚刚'},{id:'s1',title:'机械键盘：线性轴与段落轴',scene:'general',messages:[{role:'user',text:'线性轴和段落轴有什么区别？'},{role:'assistant',text:'线性轴按下的过程比较顺滑，没有明显的触发段落；段落轴在触发附近会有一个可感知的阻力变化。\n\n如果你喜欢顺畅连续的按压感，可以从线性轴试起；如果你希望每次按键都有明确反馈，可以试试段落轴。触感因具体型号而异，实际试打更容易找到喜欢的手感。'}],time:'昨天'},{id:'s2',title:'CSS Grid 的自动布局',scene:'general',messages:[{role:'user',text:'Grid 如何自动安排卡片？'},{role:'assistant',text:'可以为容器定义自动重复的列，让浏览器按可用宽度安排卡片。\n\ngrid-template-columns: repeat(auto-fit, minmax(200px, 1fr));\n\n这里每列最小为 200px，剩余空间由各列均分。再配合 gap 设置卡片之间的间距。'}],time:'昨天'}];
 let currentId='s0',drafts=[],currentDraft=null,writingTimer=null;
 const current=()=>sessions.find(s=>s.id===currentId);

 const transcript=[['00:00','今天聊聊显示器选购中容易混淆的两个参数。'],['00:48','刷新率，是屏幕每秒更新画面的次数。'],['02:10','144Hz 表示每秒可以更新 144 幅画面。'],['03:25','很多人会把刷新率和响应时间混在一起。'],['03:42','刷新率决定每秒显示多少幅画面，响应时间决定像素变色有多快。'],['04:06','如果像素响应速度跟不上，上一帧的残影就可能留到下一帧。'],['04:28','144Hz 每一帧的时间，大约是 6.94 毫秒。'],['07:16','过冲和拖影都需要结合实际运动画面观察。'],['10:25','选购前，除了数字，也要关注实际运动清晰度。'],['12:18','这一节就到这里。']];
 const transcriptText=transcript.map(([t,s])=>'['+t+'] '+s).join('\n');
 const timeLabel=seconds=>String(Math.floor(seconds/60)).padStart(2,'0')+':'+String(seconds%60).padStart(2,'0');
 function sourceIds(){const ids=[...(current().sources||[])];if(includeSource&&scene!=='general'&&!ids.includes(scene))ids.push(scene);return ids;}
 function setMenu(open,focus=true){menuOpen=open;$('#more-menu').classList.toggle('hidden',!open);$('#more-button').setAttribute('aria-expanded',String(open));if(focus){if(open)$('#tasks-button').focus();else $('#more-button').focus();}}
 function updateTasks(){const pending=drafts.filter(d=>d.status!=='success');$('#task-count').textContent=drafts.length||'';$('#more-button').classList.toggle('has-pending',pending.length>0);$('#more-button').setAttribute('aria-label',pending.length?'更多，有'+pending.length+'项待处理笔记':'更多');}
 async function copySubtitle(){try{await navigator.clipboard.writeText(transcriptText);toast('字幕已复制');}catch{toast('当前环境无法复制，请选择字幕文本后复制');}}
 function saveSubtitle(){let d=drafts.find(d=>d.id===subtitleDraftId);if(d?.status==='writing')return;if(!d){d={id:'sub'+Date.now(),title:scenes.video.title+'-字幕',body:transcriptText,tags:'视频字幕',links:'',source:scenes.video.full,status:'draft'};drafts.unshift(d);subtitleDraftId=d.id;}if(d.status==='success'){toast('字幕已存入 Obsidian（演示）');return;}writeNote(d.id);}

 function announce(text){$('#announce').textContent=text;}
 function toast(text){clearTimeout(toastTimer);$('#toast').textContent=text;$('#toast').classList.remove('hidden');announce(text);toastTimer=setTimeout(()=>$('#toast').classList.add('hidden'),2600);}
 function renderHost(){
  const nav='<div class="host-nav"><div class="host-brand"><span class="host-mark">读</span>见知</div><div class="host-nav-right"><span>技术与日常</span><span>我的收藏</span><span>○</span></div></div>';
  const meta='<div class="host-meta"><span>见知编辑部</span><i></i><span>8 分钟阅读</span><i></i><span>显示技术</span></div>';
  const intro='<p>把刷新率调高之后，移动的画面真的就会更清晰吗？要回答这个问题，我们需要先分清两个经常一起出现的参数。</p>';
  const video='<div class="video-frame"><div class="video-canvas"><div class="video-top"><span>显示器选购指南</span><span>02 / 核心参数</span></div><div class="technical-comparison"><div><div class="technical-number">144<span class="technical-unit">Hz</span></div><div class="technical-label">每秒更新的画面数量</div><div class="frames"><span></span><span></span><span></span><span></span><span></span><span></span></div></div><div class="comparison-divide"></div><div><div class="technical-number">6.94<span class="technical-unit">ms</span></div><div class="technical-label">留给每一帧的时间</div><div class="pixel-track"></div></div></div></div><div class="video-controls">Ⅱ <span>03:42 / 12:18</span><div class="video-progress"><span></span></div><span>1×</span><span>⌗</span></div></div>';
  if(scene==='video')$('#host').innerHTML=nav+'<div class="host-kicker">知识放映室 / DISPLAY 003</div><h1>'+scenes.video.full+'</h1>'+meta+video+'<div class="host-summary"><h2>这一节，聊聊「快」的两个维度</h2>'+intro+'</div><div class="host-body"><h2>内容章节</h2><div class="chapter"><span class="chapter-time">00:00</span>为什么高刷看起来更流畅？</div><div class="chapter current"><span class="chapter-time">03:42</span>刷新率与响应时间，到底差在哪</div><div class="chapter"><span class="chapter-time">07:16</span>拖影、过冲与运动清晰度</div><div class="chapter"><span class="chapter-time">10:25</span>选购前，记住这三个问题</div></div><div class="host-reading-label">虚构阅读环境 · 内容仅用于原型演示</div>';
  if(scene==='video'){const control=document.createElement('div');control.className='playback-demo';control.innerHTML='<label for="demo-playback">播放位置演示</label><input id="demo-playback" type="range" min="0" max="738" value="'+demoPosition+'" aria-label="模拟视频播放位置"><output id="demo-time">'+timeLabel(demoPosition)+'</output>';$('#host .video-frame').after(control);}
  if(scene==='article')$('#host').innerHTML=nav+'<div class="host-kicker">阅读 / 屏幕里的小知识</div><h1>'+scenes.article.full+'</h1>'+meta+'<div class="host-summary">'+intro+'<p class="article-pull">刷新得快，不代表像素来得及完成变化。</p><h2>两个数字，两件事</h2><p>刷新率告诉我们，屏幕一秒钟可以刷新多少幅画面。144Hz 的屏幕，每一帧的间隔大约是 6.94ms。</p><p>响应时间描述像素从一种颜色变成另一种颜色，需要花多长时间。它不是画面刷新的频率，而是像素实际变化的速度。</p><h2 style="margin-top:28px">残影是怎样留下来的</h2><p>想象一个白色方块在灰色背景上移动。新的画面已经来了，但部分像素还没有完成上一轮变化，移动物体后面就可能留下模糊的尾巴。</p><p>理解这两个参数的关系，比单独追求一个漂亮的数字更有帮助。</p></div><div class="host-reading-label">虚构阅读环境 · 内容仅用于原型演示</div>';
  if(scene==='general')$('#host').innerHTML=nav+'<div class="host-general"><div class="host-orbit">'+icon('message')+'</div><div class="host-kicker">留一点空白，给新的问题</div><h1>与好奇心，待在一起。</h1><p>一个突然想到的问题，一段没读懂的文字。<br>让书童陪你，把它想明白。</p><div class="quiet-list"><span>解释一个概念</span><span>整理一个想法</span><span>换个角度看看</span></div><div class="host-reading-label">虚构浏览环境 · 普通问答不引用页面</div></div>';
  $$('[data-scene]').forEach(b=>{b.setAttribute('aria-pressed',b.dataset.scene===scene);b.innerHTML=icon(b.dataset.scene==='video'?'video':b.dataset.scene==='article'?'article':'message')+scenes[b.dataset.scene].label;});
 }
 function renderSource(){
  const ids=sourceIds(),label=ids.length>1?'引用 '+ids.length+' 项':ids.length?(ids[0]==='video'?'视频字幕':'文章正文'):'普通问答';
  $('#source-trigger').innerHTML=icon(ids.length?'source':'message')+'<span>'+label+'</span>'+icon('down');
  $('#composer').placeholder='想问什么？';
 }
 function formatted(msg){
  if(msg.rich)return '<p><strong>刷新率</strong>看的是「一秒更新几次」，<strong>响应时间</strong>看的是「像素变色有多快」。</p><p><strong>刷新率，单位是 Hz。</strong>144Hz 表示屏幕每秒更新 144 次，也就是每隔约 6.94ms 显示一帧。</p><div class="math">1000 ÷ 144 ≈ 6.94ms<span>每一帧的间隔</span></div><p><strong>响应时间，通常用 ms 表示。</strong>它描述像素从一种颜色切换到另一种颜色所需的时间。</p><p class="aside">所以，高刷新率也可能有拖影。如果像素来不及完成变化，上一帧就会留下痕迹。</p>';
  return msg.text.split('\n\n').map(t=>'<p>'+esc(t)+'</p>').join('');
 }
 function renderMessages(initial=false){
  const box=$('#messages'),oldTop=box.scrollTop,nearBottom=box.scrollHeight-box.scrollTop-box.clientHeight<65;
  $('#session-title').textContent=current().title;let html='';
  if(!current().messages.length){
   const recent=sessions.find(s=>s.messages.length&&s.id!==currentId);
   html='<div class="empty empty-refined">'+logo.replace('class="logo"','class="empty-logo"')+'<h2>想问什么，直接说。</h2><p>关于眼前的内容，或刚想到的问题。</p>'+(recent?'<div class="recent-label">也可以继续之前的对话</div><button class="recent-card" data-session="'+recent.id+'">'+icon('history')+'<span>'+esc(recent.title)+'</span>'+icon('arrow')+'</button>':'')+'</div>';

  }else{
   current().messages.forEach((m,i)=>{
    if(m.role==='user')html+='<div class="question">'+esc(m.text)+(m.position!=null?'<span class="message-position">提问于视频 '+timeLabel(m.position)+'</span>':'')+'</div>';
    else html+=`<article class="answer"><div class="answer-head"><span class="answer-dot"></span><span>书童</span>${m.streaming?'<span class="generating"><span class="breathing"></span>正在梳理</span>':''}</div><div class="answer-content ${m.streaming?'stream-cursor':''}">${formatted(m)}</div>${m.source?`<button class="citation" data-action="sources">${icon('source')}${esc(m.source)}</button>`:''}${!m.streaming?`<div class="answer-actions"><button data-copy="${i}" aria-label="复制这条回答">${icon('copy')}复制</button><button class="save ${m.draftId?'saved':''}" data-testid="save-note" data-save="${i}">${icon(m.draftId?'check':'save')}${m.draftId?'查看草稿':'存为笔记'}</button><span class="answer-meta">${m.stopped?'已停止':'刚刚'}</span></div>`:''}</article>`;
   });
  }
  box.innerHTML=html;
  if(!initial){box.style.scrollBehavior='auto';box.scrollTop=forceBottom||nearBottom?box.scrollHeight:oldTop;box.style.scrollBehavior='';}
  $('#jump-bottom').classList.toggle('hidden',initial||forceBottom||nearBottom||!current().messages.length);
  $('#send').innerHTML=icon(streamTimer?'stop':'up');$('#send').setAttribute('aria-label',streamTimer?'停止生成':'发送问题');$('#send').disabled=!streamTimer&&!$('#composer').value.trim();$('#send').title=streamTimer?'停止生成':'发送问题';$('#composer-status').textContent=streamTimer?'正在回答，可以随时停止':'Enter 发送 · Shift + Enter 换行';
 }
 function answerFor(q){
  if(/例子/.test(q))return '想象一块 144Hz 屏幕，每隔约 6.94ms 就换一张新画面。\n\n如果某些像素完成变色需要 10ms，新的一帧来了，它们还没来得及跟上，移动物体后面就可能留下一点尾巴。\n\n就像翻书已经翻到下一页，上一页的墨迹却还没有完全褪去。这个例子是为了说明两者的关系；实际表现还与像素转换类型、驱动设置等有关。';
  if(/刷新|响应|高刷|拖影|显示器/.test(q))return '是的，高刷新率也可能出现拖影。\n\n刷新率决定画面更新的频率，响应时间决定像素完成颜色变化的速度。144Hz 的每帧间隔约为 6.94ms；如果像素变化跟不上，上一帧的痕迹就可能延续到下一帧。\n\n所以，选显示器时除了看刷新率，也要关注实际运动清晰度，以及是否出现明显过冲。';
  if(/总结|主要|讲了|这段/.test(q)&&scene!=='general')return '这段内容区分了刷新率和响应时间：前者描述画面更新的频率，后者描述像素颜色转换的速度。\n\n144Hz 意味着每一帧大约相隔 6.94ms。如果像素响应慢于这个间隔，即使刷新率很高，也可能产生拖影。\n\n可以记住：更新得快，也需要像素跟得上。';
  if(/键盘|线性轴|段落轴/.test(q))return '线性轴的按压过程比较顺滑，段落轴会在触发附近带来明确的阻力变化。\n\n你可以先留意自己更偏好连续顺畅的按压，还是有提示感的反馈，再通过实际试打比较。不同型号之间的差别也很明显。';
  if(/CSS|Grid|布局/i.test(q))return 'CSS Grid 适合处理行与列共同组成的布局。可以先确定容器的列，再让内容按照网格自动排列。\n\n例如 repeat(auto-fit, minmax(200px, 1fr)) 可以让卡片随可用宽度调整列数。\n\n如果你提供具体的页面目标，我们还可以继续拆解布局方式。';
  return '关于「'+q.trim().slice(0,80)+'」，我们可以先把问题拆成两个部分：你想了解的核心概念，以及它在具体情境中怎样起作用。\n\n先从一个熟悉的例子开始，再把其中的条件和结果对应起来，通常会更容易想明白。\n\n你可以继续补充你最想弄清楚的部分，我们一起把它展开。';
 }
 function stopStream(){if(!streamTimer)return;clearInterval(streamTimer);streamTimer=null;const m=current().messages.at(-1);if(m?.streaming){m.streaming=false;m.stopped=true;}renderMessages();announce('回答已停止，已保留生成的内容');}
 function send(text){
  if(streamTimer){stopStream();return;}const q=(text??$('#composer').value).trim();if(!q){$('#composer').focus();return;}
  const sess=current();if(!sess.messages.length)sess.title=q.length>14?q.slice(0,14)+'…':q;sess.time='刚刚';sess.sources=sourceIds();sess.messages.push({role:'user',text:q,...(scene==='video'?{position:demoPosition}:{})});const full=answerFor(q),m={role:'assistant',text:'',streaming:true,source:sourceIds().length?sourceIds().map(id=>scenes[id].source).join('、'):null};sess.messages.push(m);$('#composer').value='';$('#composer').style.height='43px';forceBottom=true;let count=0;
  m.text=full.slice(0,5);count=5;streamTimer=setInterval(()=>{count=Math.min(count+5,full.length);m.text=full.slice(0,count);if(count===full.length){clearInterval(streamTimer);streamTimer=null;m.streaming=false;announce('回答已完成');}renderMessages();},30);renderMessages();$('#composer').focus();
 }
 function newChat(){stopStream();lastActive=currentId;currentId='s'+Date.now();sessions.unshift({id:currentId,title:'新的对话',scene,sources:scene==='general'?[]:[scene],messages:[],time:'刚刚'});forceBottom=true;closeLayer(false);renderSource();renderMessages();$('#composer').focus();}
 function openSession(id){stopStream();currentId=id;lastActive=id;forceBottom=true;closeLayer(false);renderSource();renderMessages();$('#composer').focus();}
 function switchScene(next){if(next===scene)return;stopStream();scene=next;includeSource=next!=='general';setMenu(false,false);renderHost();renderSource();if(sessionPerTab)newChat();else{closeLayer(false);renderMessages();toast('已切换页面，继续当前对话');}}
 function openLayer(name){const fromMenu=menuOpen;setMenu(false,false);restoreFocus=fromMenu?$('#more-button'):document.activeElement;activeLayer=name;$('#layer').classList.remove('hidden');renderLayer();$('#layer').focus();}
 function closeLayer(restore=true){$('#layer').classList.add('hidden');activeLayer='';if(restore&&restoreFocus?.isConnected&&restoreFocus!==document.body)restoreFocus.focus();else if(restore)$('#composer').focus();}
 function layerShell(title,body,bottom='',detail=''){return `<div class="layer-top"><button class="icon-button" data-close-layer aria-label="返回对话">${icon('back')}</button><h2 id="layer-heading">${title}</h2><span class="layer-detail">${detail}</span></div><div class="layer-content">${body}</div>${bottom?'<div class="layer-bottom">'+bottom+'</div>':''}`;}
 function renderLayer(){
  let body='',bottom='',title='',detail='';
  if(activeLayer==='history'){
   title='会话历史';body='<p class="layer-caption">接着聊，不用从头说起。</p><h3>最近</h3>'+sessions.filter(s=>s.messages.length).map(s=>`<button class="history-item" data-session="${s.id}">${icon('message')}<div><span class="history-name">${esc(s.title)}</span><span class="history-preview">${esc(s.messages.filter(m=>m.role==='user').at(-1)?.text||'新的对话')} · ${esc(s.time)}</span></div>${icon('chevron','class="chev"')}</button>`).join('');
  }
  if(activeLayer==='sources'){
   title='参考资料';detail='本次对话';const ids=sourceIds();
   body=ids.length?'<p class="layer-caption">本次对话可参考的内容。</p>'+ids.map(id=>'<div class="reference-item"><span class="reference-kind">'+(id==='video'?'视频字幕 · 已引入':'文章正文')+'</span><h3>'+esc(scenes[id].full)+'</h3>'+(id==='video'?'<p>带时间戳字幕 · 演示样例</p><button class="reference-open" data-action="transcript">查看字幕全文'+icon('arrow')+'</button>':'<p>'+esc(scenes[id].quote)+'</p>')+'</div>').join(''):'<div class="compact-state">当前没有页面参考资料，可以直接提问。</div>';
   bottom='<button class="secondary" data-close-layer>回到对话</button>';
  }
  if(activeLayer==='transcript'){
   title='视频字幕';detail='演示样例';const d=drafts.find(d=>d.id===subtitleDraftId);
   body='<h3>'+esc(scenes.video.full)+'</h3><p class="layer-caption">带时间戳的字幕样例，供核对、复制或保存。</p><div class="transcript-full">'+transcript.map(([t,s])=>'<div class="transcript-row"><time>'+t+'</time><span>'+esc(s)+'</span></div>').join('')+'</div>';
   bottom='<button class="secondary" id="copy-subtitle">'+icon('copy')+'复制字幕</button><span class="spacer"></span><button class="primary" id="save-subtitle" '+(d?.status==='writing'?'disabled':'')+'>'+icon(d?.status==='success'?'check':'save')+(d?.status==='writing'?'正在存入…':d?.status==='success'?'已存入':d?.status==='failed'?'重试写入':'存入 Obsidian')+'</button>';
   if(d?.status==='failed')body+='<p class="inline-failure" role="alert">写入失败，字幕仍保留，可重试。</p>';
  }
  if(activeLayer==='settings'){
   title='设置';body='<h3>对话方式</h3><div class="setting-row"><div><div class="setting-name">每个标签页独立会话</div><div class="setting-desc">打开新页面时，从新对话开始。仍可接续最近的话题。</div></div><button class="switch" role="switch" data-testid="session-per-tab" aria-label="每个标签页独立会话" aria-checked="'+sessionPerTab+'"></button></div><div class="setting-row"><div><div class="setting-name">默认保持安静</div><div class="setting-desc">由你唤出，不主动展开或打断阅读。</div></div><button class="switch" role="switch" id="quiet-setting" aria-label="默认保持安静" aria-checked="'+quiet+'"></button></div><h3>Obsidian</h3><div class="connection"><span class="dot"></span><div><strong>我的知识库</strong><small>演示连接 · 本机知识库</small></div>'+icon('check')+'</div><label class="form-label" for="archive-path">笔记归档位置</label><input class="field" id="archive-path" value="'+esc(window.archivePath||'收件箱/书童')+'" placeholder="例如：收件箱/书童"><label class="form-label" for="save-feedback">保存反馈</label><select class="field" id="save-feedback"><option value="quiet">轻量提示，不打断阅读</option><option value="detail">展示任务结果</option></select><h3>随时唤出</h3><div class="setting-row"><div><div class="setting-name">Alt + Shift + S</div><div class="setting-desc">展开或收起书童，保留当前对话。</div></div>'+icon('message')+'</div>';bottom='<span class="note-state" id="settings-state">偏好仅在本次体验中生效</span><span class="spacer"></span><button class="primary" id="save-settings">保存设置</button>';
  }
  if(activeLayer==='tasks'){
   title='笔记与任务';detail=drafts.length?drafts.length+' 项':'';body='<p class="layer-caption">想留下的内容，都在这里。</p>'+(drafts.length?drafts.map(d=>`<div class="task-card"><div class="task-header">${icon(d.status==='success'?'check':d.status==='failed'?'alert':d.status==='writing'?'clock':'save')}<span>${esc(d.title)}</span><span class="task-status">${d.status==='success'?'已存入':d.status==='failed'?'写入失败':d.status==='writing'?'写入中':'草稿已保存'}</span></div><p>${esc(d.status==='success'?(window.archivePath||'收件箱/书童')+'/'+d.title+'.md':d.status==='failed'?'知识库暂时未响应，草稿仍保留在这里。':'保留完整回答，可以继续整理后再存入。')}</p><div class="task-actions"><button class="text-button" data-open-draft="${d.id}">${icon('article')}${d.status==='success'?'查看笔记':'查看草稿'}</button>${d.status==='failed'?`<button class="text-button" data-testid="retry-write" data-retry="${d.id}">${icon('refresh')}重试写入</button>`:''}</div></div>`).join(''):'<div class="empty"><div class="status-icon">'+icon('save')+'</div><h2>有用的回答，值得留下</h2><p>点击回答下的「存为笔记」，<br>草稿会保存在这里，等你整理。</p></div>');
  }
  if(activeLayer==='note'&&currentDraft){
   const d=currentDraft;title=d.status==='success'?'笔记已存入':'笔记草稿';detail=d.status==='success'?'Obsidian':'自动保留';
   if(noteMode==='edit'){
    body='<label class="form-label" for="note-title" style="margin-top:0">标题</label><input class="field" id="note-title" value="'+esc(d.title)+'"><label class="form-label" for="note-body">正文</label><textarea class="field note-editor" id="note-body">'+esc(d.body)+'</textarea><label class="form-label" for="note-tags">标签，用逗号分隔</label><input class="field" id="note-tags" value="'+esc(d.tags)+'"><label class="form-label" for="note-links">关联笔记，用逗号分隔</label><input class="field" id="note-links" value="'+esc(d.links)+'"><p class="spec-note">关联笔记将以 [[双链]] 保存。</p>';bottom='<span class="note-state">'+icon('save')+'草稿已保存</span><span class="spacer"></span><button class="primary" id="preview-note">保存并预览</button>';
   }else{
    body=(d.status==='success'?'<div class="state-card success" style="margin-bottom:20px"><div class="status-icon">'+icon('check')+'</div><h3>已存入 Obsidian</h3><p>'+esc(window.archivePath||'收件箱/书童')+'/'+esc(d.title)+'.md</p><div class="note-state ok">'+icon('check')+'演示写入完成</div></div>':'')+'<h3 class="note-title">'+esc(d.title)+'</h3><div class="note-document">'+esc(d.body)+'</div><div class="note-meta">'+d.tags.split(/[,，]/).map(t=>t.trim()).filter(Boolean).map(t=>'<span class="tag"># '+esc(t.replace(/^#/,''))+'</span>').join('')+'</div><div class="note-meta">'+d.links.split(/[,，]/).map(t=>t.trim().replace(/^\[\[|\]\]$/g,'')).filter(Boolean).map(t=>'<span class="backlink">[['+esc(t)+']]</span>').join('')+'</div>'+(d.source?'<p class="spec-note">来源：'+esc(d.source)+'</p>':'')+(d.status==='failed'?'<div class="state-card" style="margin-top:20px"><h3>暂时没能写入知识库</h3><p>连接暂时未响应。草稿已保留，可以稍后重试。</p></div>':'');
    bottom=d.status==='success'?'<button class="secondary" data-close-layer>继续阅读</button><span class="spacer"></span><button class="text-button" data-action="tasks">查看任务</button>':`<button class="secondary" data-testid="edit-note" id="edit-note" ${d.status==='writing'?'disabled':''}>${icon('edit')}编辑</button><span class="spacer"></span><button class="primary" data-testid="${d.status==='failed'?'retry-write':'confirm-write'}" id="confirm-write" ${d.status==='writing'?'disabled':''}>${icon(d.status==='failed'?'refresh':d.status==='writing'?'clock':'save')}${d.status==='failed'?'重试写入':d.status==='writing'?'正在存入…':'存入 Obsidian'}</button>`;
    if(d.status==='draft')body='<div class="note-state ok" style="margin-bottom:18px">'+icon('check')+'草稿已保存 · 尚未存入知识库</div>'+body;
   }
  }
  updateTasks();$('#layer').innerHTML=layerShell(title,body,bottom,detail);
  if(activeLayer==='settings')$('#save-feedback').value=window.feedbackMode||'quiet';
 }
 function saveNote(index){const m=current().messages[index];if(m.draftId)currentDraft=drafts.find(d=>d.id===m.draftId);else{currentDraft={id:'d'+Date.now(),title:/刷新|高刷|显示器/.test(m.text)?'刷新率与响应时间的区别':current().title,body:m.text,tags:scene==='general'?'知识笔记':'显示器, 概念辨析',links:scene==='general'?'我的知识索引':'显示器选购',source:m.source||'',status:'draft'};drafts.unshift(currentDraft);m.draftId=currentDraft.id;}noteMode='preview';renderMessages();openLayer('note');announce('草稿已保存，尚未存入知识库');}
 function persistDraft(){if(!currentDraft)return;currentDraft.title=$('#note-title')?.value.trim()||'未命名笔记';currentDraft.body=$('#note-body')?.value||'';currentDraft.tags=$('#note-tags')?.value||'';currentDraft.links=$('#note-links')?.value||'';}
 function writeNote(id){const d=id?drafts.find(x=>x.id===id):currentDraft;if(!d||d.status==='writing')return;currentDraft=d;d.status='writing';renderLayer();announce('正在存入知识库');setTimeout(()=>{const fail=$('#write-mode').value==='fail';d.status=fail?'failed':'success';updateTasks();if(['note','tasks','transcript'].includes(activeLayer))renderLayer();toast(fail?'写入失败，草稿已保留':'已存入 Obsidian（演示）');if(window.feedbackMode==='detail'&&activeLayer!=='note')openLayer('tasks');},1050);}
 async function copyAnswer(index){const text=current().messages[index].text;try{if(navigator.clipboard&&window.isSecureContext)await navigator.clipboard.writeText(text);else{const el=document.createElement('textarea');el.value=text;el.style.cssText='position:fixed;left:-9999px';document.body.append(el);el.select();const ok=document.execCommand('copy');el.remove();if(!ok)throw Error();}toast('回答已复制');}catch{toast('当前环境无法复制，请选中回答后手动复制');}}
 function toggleCollapsed(next){setMenu(false,false);collapsed=next??!collapsed;if(collapsed){if(activeLayer)closeLayer(false);$('#squire').classList.add('hidden');$('#launcher').classList.remove('hidden');$('#launcher').focus();}else{$('#squire').classList.remove('hidden');$('#launcher').classList.add('hidden');$('#composer').focus();}announce(collapsed?'书童已收起':'书童已展开，当前会话已恢复');}
 document.addEventListener('click',e=>{
  const b=e.target.closest('button');if(!b)return;
  if(b.dataset.scene){switchScene(b.dataset.scene);return;}
  if(b.dataset.session){openSession(b.dataset.session);return;}
  if(b.dataset.prompt){send(b.dataset.prompt);return;}
  if(b.dataset.copy!==undefined){copyAnswer(Number(b.dataset.copy));return;}
  if(b.dataset.save!==undefined){saveNote(Number(b.dataset.save));return;}
  if(b.dataset.openDraft){currentDraft=drafts.find(d=>d.id===b.dataset.openDraft);noteMode='preview';openLayer('note');return;}
  if(b.dataset.retry){writeNote(b.dataset.retry);return;}
  if(b.hasAttribute('data-close-layer')){if(activeLayer==='transcript'){openLayer('sources');return;}if(activeLayer==='note'&&noteMode==='edit')persistDraft();closeLayer();return;}
  if(b.dataset.action){openLayer(b.dataset.action);return;}
  if(b.dataset.specToast){toast('这是'+b.dataset.specToast+'的样张');return;}
  if(b.dataset.testid==='session-per-tab'){sessionPerTab=!sessionPerTab;b.setAttribute('aria-checked',sessionPerTab);return;}
  switch(b.id){case 'send':send();break;case 'more-button':setMenu(!menuOpen);break;case 'copy-subtitle':copySubtitle();break;case 'save-subtitle':saveSubtitle();break;case 'source-trigger':openLayer('sources');break;case 'tasks-button':openLayer('tasks');break;case 'settings-button':openLayer('settings');break;case 'include-source':includeSource=!includeSource;b.setAttribute('aria-checked',includeSource);renderSource();break;case 'quiet-setting':quiet=!quiet;b.setAttribute('aria-checked',quiet);break;case 'save-settings':window.archivePath=$('#archive-path').value.trim()||'收件箱/书童';window.feedbackMode=$('#save-feedback').value;$('#settings-state').textContent='设置已保存';$('#settings-state').classList.add('ok');toast('设置已保存');break;case 'edit-note':noteMode='edit';renderLayer();$('#note-title').focus();break;case 'preview-note':persistDraft();noteMode='preview';renderLayer();toast('草稿已保存');break;case 'confirm-write':writeNote();break;case 'jump-bottom':forceBottom=true;$('#messages').scrollTop=$('#messages').scrollHeight;$('#jump-bottom').classList.add('hidden');break;case 'launcher':toggleCollapsed(false);break;}
  if(b.dataset.testid==='new-chat')newChat();if(b.dataset.testid==='history')openLayer('history');if(b.dataset.testid==='collapse')toggleCollapsed(true);
 });
 $('#composer').addEventListener('compositionstart',()=>isComposing=true);$('#composer').addEventListener('compositionend',()=>isComposing=false);
 $('#composer').addEventListener('keydown',e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing&&!isComposing&&e.keyCode!==229){e.preventDefault();send();}});
 $('#composer').addEventListener('input',()=>{const x=$('#composer');x.style.height='auto';x.style.height=Math.min(110,Math.max(43,x.scrollHeight))+'px';$('#send').disabled=!streamTimer&&!x.value.trim();});
 $('#messages').addEventListener('scroll',()=>{const box=$('#messages');forceBottom=box.scrollHeight-box.scrollTop-box.clientHeight<65;$('#jump-bottom').classList.toggle('hidden',forceBottom);},{passive:true});
 $('#layer').addEventListener('input',e=>{if(activeLayer==='note'&&noteMode==='edit'&&e.target.matches('input,textarea'))persistDraft();});
 document.addEventListener('keydown',e=>{if(e.altKey&&e.shiftKey&&e.code==='KeyS'){e.preventDefault();toggleCollapsed();return;}if(e.key==='Escape'){e.preventDefault();if(activeLayer==='transcript'){openLayer('sources');}else if(activeLayer){if(activeLayer==='note'&&noteMode==='edit')persistDraft();closeLayer();}else if(!collapsed)toggleCollapsed(true);}if(e.key==='Tab'&&activeLayer){const all=[...$('#layer').querySelectorAll('button:not(:disabled),input,textarea,select,[tabindex="0"]')],first=all[0],last=all.at(-1);if(e.shiftKey&&(document.activeElement===first||document.activeElement===$('#layer'))){e.preventDefault();last?.focus();}else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first?.focus();}}});
 $('[data-testid="collapse"]').innerHTML=icon('minus');$('#history-chevron').innerHTML=icon('down');$('[data-testid="new-chat"]').innerHTML=icon('plus');$('#more-button').innerHTML='<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.5"/><circle cx="12" cy="12" r="1.5"/><circle cx="19" cy="12" r="1.5"/></svg>';$('#jump-bottom').innerHTML=icon('down')+'最新回答';$('#launcher').innerHTML=logo;
 document.addEventListener('pointerdown',e=>{if(menuOpen&&!e.target.closest('#more-menu,#more-button'))setMenu(false,false);});
 document.addEventListener('keydown',e=>{if(!menuOpen)return;const items=[$('#tasks-button'),$('#settings-button')],i=items.indexOf(document.activeElement);if(e.key==='Escape'){e.preventDefault();e.stopImmediatePropagation();setMenu(false);}else if(['ArrowDown','ArrowUp','Home','End'].includes(e.key)){e.preventDefault();e.stopImmediatePropagation();items[e.key==='Home'?0:e.key==='End'?items.length-1:(i+(e.key==='ArrowUp'?-1:1)+items.length)%items.length].focus();}else if(e.key==='Tab')setMenu(false,false);},true);
 document.addEventListener('input',e=>{if(e.target.id==='demo-playback'){demoPosition=Number(e.target.value);$('#demo-time').textContent=timeLabel(demoPosition);const time=$('#host .video-controls span');if(time)time.textContent=timeLabel(demoPosition)+' / 12:18';}});
 renderHost();renderSource();renderMessages(true);forceBottom=false;
})();
