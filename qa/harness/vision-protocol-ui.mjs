// node qa/harness/vision-protocol-ui.mjs。设置页全组件，隔离的浏览器配置和内存数据。
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';

const { outputFiles } = await build({
  stdin: { contents: `
    import { h, render } from 'preact';
    import { App } from './src/options/App';
    import { visionKey } from './src/lib/vision-capability';
    const profile = { id:'p', name:'测试模型', provider:'自定义', protocol:'chat-completions',
      baseUrl:'http://127.0.0.1:12345/v1', model:'synthetic', apiKey:'synthetic' };
    const db = { 'ps.wizardDone':true, 'ps.modelProfiles.local':[profile],
      'ps.modelProfiles.meta':{activeId:'p',sync:false,initialized:true} };
    const listeners = new Set();
    window.clears = 0;
    window.chrome = {
      commands:{getAll:async()=>[{name:'region-annotation',description:'区域标注',shortcut:'Alt+Shift+V'}]},
      storage:{onChanged:{addListener:f=>listeners.add(f),removeListener:f=>listeners.delete(f)},
        local:{get:async()=>structuredClone(db),set:async v=>Object.assign(db,v),remove:async()=>{}},
        sync:{get:async()=>({}),set:async()=>{}}},
      runtime:{getManifest:()=>({version:'test'}),sendMessage:async({type,settings})=>{
        if(type==='llm.test'){
          const key=await visionKey(settings);
          window.publish=(state,checking)=>{db[key]={state,checking,at:Date.now()};for(const f of listeners) f({[key]:{newValue:db[key]}},'local');};
          window.publish('unknown',true);
          return {ok:true,message:'连接成功'};
        }
        if(type==='visual.clear')window.clears++;
        return {ok:true,bytes:window.clears?0:1572864};
      }},
    };
    render(h(App,{}),document.body);
  `, resolveDir: process.cwd(), loader:'tsx' },
  bundle:true, write:false, outdir:'.tmp/vision-ui', format:'iife', jsx:'automatic', jsxImportSource:'preact',
});
const tmp = resolve('.tmp');
await mkdir(tmp, {recursive:true});
process.env.TEMP = process.env.TMP = tmp;
const browser = await chromium.launch({channel:'msedge',headless:true});
try {
  for (const width of [360,1280]) {
    const page = await browser.newPage({viewport:{width,height:800}});
    const errors = [];
    page.on('pageerror',e=>errors.push(e.message));
    page.setDefaultTimeout(4500);
    await page.route('**/*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><body></body>'}));
    await page.goto('https://example.invalid/');
    await page.addStyleTag({content:outputFiles.find(f=>f.path.endsWith('.css')).text});
    await page.addScriptTag({content:outputFiles.find(f=>f.path.endsWith('.js')).text});
    await page.getByTestId('profile-test').click();
    await page.getByText('图片识别 · 检测中…').waitFor();
    await page.evaluate(()=>window.publish('supported',false));
    await page.getByText('图片识别 · 支持').waitFor();
    await page.getByTestId('settings-nav-shortcuts').click();
    await page.getByText('Alt+Shift+V',{exact:true}).waitFor();
    await page.getByTestId('settings-nav-conversation').click();
    await page.getByText('已用 1.5 MiB').waitFor();
    const clear=page.getByRole('button',{name:'清除图片缓存'});
    await clear.click();
    assert.equal(await page.evaluate(()=>document.activeElement.textContent),'取消');
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(()=>window.clears),0);
    await clear.click();
    await page.getByRole('button',{name:'确认清除'}).click();
    await page.getByText('已清除图片缓存',{exact:false}).waitFor();
    assert.equal(await page.evaluate(()=>window.clears),1);
    assert.deepEqual(errors,[]);
    console.log('PASS',width,'设置页状态、快捷键、用量、确认焦点、取消和清除');
    await page.close();
  }
} finally { await browser.close(); }
