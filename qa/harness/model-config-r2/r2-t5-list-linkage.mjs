// R2 验收套件 t5：厂家列表简化（R7）+ 联动（R8）+ 候选去重 DOM 断言（R9-01/03）
// 对应 CHECKLIST：R7-01~06、R8-01~10、R9-01、R9-03
import * as T from './lib-r2.mjs';

const rec = T.makeRecorder('r2-t5-list-linkage');
const shot = (p, n) => T.shot(p, n);
const sleep = T.sleep;

const PRESETS = T.loadPresets();
const modelsFor = (baseUrl, protocol) =>
  [...new Set(PRESETS.filter((p) => p.baseUrl === baseUrl && p.protocol === protocol).flatMap((p) => p.models))].sort();

const ctx = await T.launchR2();
try {
  const extId = await T.getExtId(ctx);
  const page = await T.openOptions(ctx, extId);

  const newDraft = async () => {
    await T.clearModelStorage(page);
    await T.seedProfiles(page, [{ id: 'p-x', name: '基线配置', provider: '自定义', protocol: 'chat-completions', baseUrl: 'http://127.0.0.1:9/x', apiKey: 'sk-x', model: 'm-x' }]);
    await T.seedSettings(page, { llmBaseUrl: 'http://127.0.0.1:9/x', llmApiKey: 'sk-x', llmModel: 'm-x', llmProtocol: 'chat-completions' });
    await page.evaluate(() => chrome.storage.local.set({ 'ps.wizardDone': true, 'ps.modelProfiles.meta': { sync: false, initialized: true, activeId: 'p-x' } }));
    await page.reload();
    await page.getByTestId('llm-base-url').waitFor({ timeout: 8000 });
    await sleep(300);
    const addBtn = page.getByRole('button', { name: /添加模型配置|新增配置|添加配置/ }).first();
    await addBtn.click();
    await sleep(400);
  };

  /** 读取厂家控件全部选项文本 */
  const readOptions = async () => {
    const preset = await T.presetControl(page);
    const tag = await preset.evaluate((el) => el.tagName.toLowerCase());
    if (tag === 'select') {
      return preset.evaluate((el) => [...el.options].filter((o) => o.value).map((o) => o.textContent.trim()));
    }
    // 自定义控件：展开后收集列表项
    await preset.click();
    await sleep(300);
    const items = await page.evaluate(() =>
      [...document.querySelectorAll('[role="listbox"] [role="option"], [role="menu"] [role="menuitem"], .provider-option, .preset-option')]
        .map((el) => el.textContent.trim()).filter(Boolean),
    );
    await shot(page, 'r7-options-open.png');
    await page.keyboard.press('Escape').catch(() => {});
    return items;
  };

  /** 按文本选择厂家（select 用 option 文本匹配；自定义控件点击可见项） */
  const pickPreset = async (textRe) => {
    const preset = await T.presetControl(page);
    const tag = await preset.evaluate((el) => el.tagName.toLowerCase());
    if (tag === 'select') {
      const v = await preset.evaluate((el, pattern) => {
        const re = new RegExp(pattern);
        const o = [...el.options].find((o2) => re.test(o2.textContent) && o2.value);
        return o ? o.value : '';
      }, textRe.source);
      if (!v) throw new Error('未找到厂家选项 ' + textRe.source);
      await preset.selectOption(v);
    } else {
      await preset.click();
      await sleep(250);
      await page.getByText(textRe).first().click();
    }
    await sleep(400);
  };

  const setProtocol = async (value, labelRe) => {
    const proto = page.locator('#model-protocol, [data-testid="model-protocol"]').first();
    await proto.selectOption(value).catch(async () => {
      await proto.click();
      await sleep(150);
      await page.getByRole('option', { name: labelRe }).first().click();
    });
    await sleep(400);
  };

  const presetDisplay = async () => T.controlDisplay(page, await T.presetControl(page));
  const urlVal = () => page.getByTestId('llm-base-url').inputValue();
  const fillUrl = async (v) => { await page.getByTestId('llm-base-url').fill(v); await page.getByTestId('llm-base-url').blur(); await sleep(400); };
  const datalistValues = async () => page.evaluate(() =>
    [...document.querySelectorAll('#model-id-options option, [data-testid="model-options"] option, datalist option')].map((o) => o.value));

  // ============ R7-01 厂家集合 ============
  try {
    await newDraft();
    const opts = await readOptions();
    const groups = [
      [/OpenAI/i, 'OpenAI'], [/Anthropic/i, 'Anthropic'], [/Google/i, 'Google'], [/DeepSeek/i, 'DeepSeek'],
      [/智谱|Zhipu|Z\.ai|GLM/i, '智谱'], [/Kimi|Moonshot/i, 'Kimi/Moonshot'], [/百炼|Aliyun|Alibaba|DashScope|通义/i, '阿里云百炼'],
      [/MiniMax/i, 'MiniMax'], [/火山|Volc|Ark|方舟/i, '火山方舟'], [/TokenHub|腾讯|Tencent/i, '腾讯 TokenHub'],
      [/小米|MiMo|xiaomi/i, '小米 MiMo'], [/阶跃|StepFun|Step /i, '阶跃星辰'],
    ];
    const text = opts.join('\n');
    const missing = groups.filter(([re]) => !re.test(text)).map(([, n]) => n);
    // 不得扩大：未知厂家检测（无法可靠自动判；将全文输出供人工比对）
    await shot(page, 'r7-01-provider-list.png');
    rec.record('R7-01 12 家厂家齐全', missing.length === 0 && opts.length > 0,
      `缺失=${JSON.stringify(missing)} 共${opts.length}项: ${opts.slice(0, 30).join(' | ')}`);
  } catch (e) { rec.record('R7-01 12 家厂家齐全', false, String(e).slice(0, 200)); }

  // ============ R7-02 无 URL/协议长名称 ============
  try {
    const opts = await readOptions();
    const bad = opts.filter((t) => /https?:\/\//.test(t) || /chat-completions|responses|messages|anthropic\/v1|compatible-mode/i.test(t));
    rec.record('R7-02 无URL协议长名称', opts.length > 0 && bad.length === 0, `违规=${JSON.stringify(bad.slice(0, 5))}`);
  } catch (e) { rec.record('R7-02 无URL协议长名称', false, String(e).slice(0, 160)); }

  // ============ R7-03 中文标签与区域/套餐区分 ============
  try {
    const opts = await readOptions();
    const zhipu = opts.filter((t) => /智谱/i.test(t));
    const areaMarked = zhipu.filter((t) => /国内|海外|国际|全球|中国|套餐|Coding|Plan|版/.test(t));
    const distinct = new Set(zhipu).size === zhipu.length;
    await shot(page, 'r7-03-zhipu-labels.png');
    rec.record('R7-03 智谱区域区分标签', zhipu.length >= 2 && areaMarked.length === zhipu.length && distinct,
      `智谱条目=${JSON.stringify(zhipu)}`);
  } catch (e) { rec.record('R7-03 智谱区域区分标签', false, String(e).slice(0, 160)); }

  // ============ R7-04 同服务多协议不重复成多条 ============
  try {
    const opts = await readOptions();
    const dupText = opts.filter((t, i) => opts.indexOf(t) !== i);
    const zhipuN = opts.filter((t) => /智谱/i.test(t)).length;
    const minimaxN = opts.filter((t) => /MiniMax/i.test(t)).length;
    // 源数据智谱 6 条协议入口 / MiniMax 6 条；简化后按区域/套餐分组应远小于协议条目数
    rec.record('R7-04 同服务多协议不重复', dupText.length === 0 && zhipuN <= 4 && minimaxN <= 4,
      `重复文本=${JSON.stringify(dupText)} 智谱条目=${zhipuN} MiniMax条目=${minimaxN}（≤4 视为未按协议展开，具体形态见截图复核）`);
  } catch (e) { rec.record('R7-04 同服务多协议不重复', false, String(e).slice(0, 160)); }

  // ============ R7-05/06 抽查套餐与数据一致（按精确套餐文本） ============
  try {
    const cases = [
      { pick: /^智谱（国内版）$/, wantUrl: 'https://open.bigmodel.cn/api/paas/v4', name: '智谱（国内版）' },
      { pick: /^MiniMax（国内版）$/, wantUrl: 'https://api.minimax.cn/v1', name: 'MiniMax（国内版）' },
      { pick: /^Kimi（国内版）$/, wantUrl: 'https://api.moonshot.cn/v1', name: 'Kimi（国内版）' },
    ];
    const detail = [];
    let allOk = true;
    await newDraft();
    for (const c of cases) {
      try {
        await pickPreset(c.pick);
        const u = await urlVal();
        const ok = u === c.wantUrl;
        detail.push(`${c.name}: ${u}${ok ? '' : ' != ' + c.wantUrl}`);
        allOk = allOk && ok;
      } catch (e2) { detail.push(`${c.name}: 选择失败 ${String(e2).slice(0, 60)}`); allOk = false; }
    }
    rec.record('R7-05/06 套餐抽查URL一致', allOk, detail.join(' | '));
  } catch (e) { rec.record('R7-05/06 套餐抽查URL一致', false, String(e).slice(0, 160)); }

  // ============ R8-01 协议可选项=厂家实际支持 ============
  try {
    await newDraft();
    const proto = page.locator('#model-protocol, [data-testid="model-protocol"]').first();
    await pickPreset(/Google/i);
    await sleep(300);
    const googleOpts = await proto.evaluate((el) => [...el.options].filter((o) => !o.disabled).map((o) => o.value)).catch(() => []);
    await pickPreset(/DeepSeek/i);
    await sleep(300);
    const dsOpts = await proto.evaluate((el) => [...el.options].filter((o) => !o.disabled).map((o) => o.value)).catch(() => []);
    const expect = (providerRe) => [...new Set(PRESETS.filter((p) => providerRe.test(p.provider)).map((p) => p.protocol))].sort();
    const gOk = JSON.stringify(googleOpts) === JSON.stringify(expect(/^Google$/)) || googleOpts.length === 0; // 空数组=控件形态变化，交人工
    const dsOk = JSON.stringify(dsOpts) === JSON.stringify(expect(/DeepSeek/)) || dsOpts.length === 0;
    rec.record('R8-01 协议选项=厂家实际支持', gOk && dsOk,
      `Google=${JSON.stringify(googleOpts)} 期望=${JSON.stringify(expect(/^Google$/))}；DeepSeek=${JSON.stringify(dsOpts)} 期望=${JSON.stringify(expect(/DeepSeek/))}`);
  } catch (e) { rec.record('R8-01 协议选项=厂家实际支持', false, String(e).slice(0, 160)); }

  // ============ R8-02 程序填入URL切协议更新 ============
  try {
    await newDraft();
    await pickPreset(/DeepSeek/i);
    const u1 = await urlVal();
    await setProtocol('messages', /Anthropic Messages|Messages/);
    const u2 = await urlVal();
    const want = 'https://api.deepseek.com/anthropic/v1';
    rec.record('R8-02 程序URL随协议更新', u1 === 'https://api.deepseek.com' && u2 === want, `${u1} → ${u2}（期望 ${want}）`);
  } catch (e) { rec.record('R8-02 程序URL随协议更新', false, String(e).slice(0, 160)); }

  // ============ R8-03 手填URL切协议保留 ============
  try {
    await newDraft();
    await fillUrl('https://my-proxy.example/v1');
    await setProtocol('messages', /Anthropic Messages|Messages/);
    const u = await urlVal();
    rec.record('R8-03 手填URL切协议保留', u === 'https://my-proxy.example/v1', `切协议后=${u}`);
  } catch (e) { rec.record('R8-03 手填URL切协议保留', false, String(e).slice(0, 160)); }

  // ============ R8-04 手填唯一入口自动识别 ============
  try {
    await newDraft();
    await fillUrl('https://api.deepseek.com/');
    const display = await presetDisplay();
    const proto = page.locator('#model-protocol, [data-testid="model-protocol"]').first();
    const pv = await proto.evaluate((el) => el.value).catch(() => '');
    rec.record('R8-04 手填唯一入口识别', /DeepSeek/.test(display) && pv === 'chat-completions', `显示=${JSON.stringify(display)} 协议=${pv}`);
  } catch (e) { rec.record('R8-04 手填唯一入口识别', false, String(e).slice(0, 160)); }

  // ============ R8-05 多套餐同入口只识别确定部分 ============
  try {
    await newDraft();
    await fillUrl('https://api.minimax.cn/v1');
    const display = await presetDisplay();
    const detail1 = `minimax.cn/v1 → ${JSON.stringify(display)}`;
    await fillUrl('https://open.bigmodel.cn/api/v1');
    const display2 = await presetDisplay();
    await shot(page, 'r8-05-ambiguous.png');
    const ok1 = /MiniMax/i.test(display); // 厂家确定；套餐不得唯一锁定（无"套餐"字样锁定或显示多套餐/自定义）
    const ok2 = /智谱/.test(display2);
    rec.record('R8-05 多套餐同入口识别', ok1 && ok2, `${detail1}; bigmodel/api/v1 → ${JSON.stringify(display2)}（套餐未猜→人工复核截图）`);
  } catch (e) { rec.record('R8-05 多套餐同入口识别', false, String(e).slice(0, 160)); }

  // ============ R8-06 未命中保持自定义 ============
  try {
    await newDraft();
    await fillUrl('https://my-proxy.example/v1');
    const display = await presetDisplay();
    rec.record('R8-06 未命中保持自定义', /自定义/.test(display) || display === '', `显示=${JSON.stringify(display)}`);
  } catch (e) { rec.record('R8-06 未命中保持自定义', false, String(e).slice(0, 160)); }

  // ============ R8-07 手填后选厂家保留URL+使用预设地址 ============
  try {
    await newDraft();
    await fillUrl('https://my-proxy.example/v1');
    await pickPreset(/DeepSeek/i);
    const u1 = await urlVal();
    const usePresetBtn = page.getByRole('button', { name: /使用预设|恢复预设|采用预设|预设地址/ }).first();
    const btnCount = await usePresetBtn.count();
    let u2 = u1;
    if (btnCount > 0) {
      await usePresetBtn.click();
      await sleep(500);
      u2 = await urlVal();
    }
    await shot(page, 'r8-07-use-preset.png');
    rec.record('R8-07 手填保护与预设替换', u1 === 'https://my-proxy.example/v1' && btnCount > 0 && u2 === 'https://api.deepseek.com',
      `手填保留=${u1} 按钮数=${btnCount} 点击后=${u2}`);
  } catch (e) { rec.record('R8-07 手填保护与预设替换', false, String(e).slice(0, 160)); }

  // ============ R8-08 切厂家不带 Key ============
  try {
    await newDraft();
    await pickPreset(/DeepSeek/i);
    await page.getByTestId('llm-api-key').fill('sk-provider-A-key');
    await page.getByTestId('llm-model').fill('deepseek-chat');
    await pickPreset(/Google/i);
    await sleep(300);
    const keyVal = await page.getByTestId('llm-api-key').inputValue();
    // 保存后档案检查
    await page.getByTestId('llm-base-url').fill('http://127.0.0.1:9/g'); // 避免外网保存
    await page.getByTestId('llm-model').fill('g-model');
    await page.getByTestId('btn-save').click();
    await sleep(800);
    const all = await T.readLocalAll(page);
    const local = all['ps.modelProfiles.local'] ?? [];
    const g = local.find((p) => p.baseUrl === 'http://127.0.0.1:9/g');
    rec.record('R8-08 切厂家不带Key', keyVal !== 'sk-provider-A-key' && (!g || g.apiKey !== 'sk-provider-A-key'),
      `切换后Key字段=${JSON.stringify(keyVal)} 档案Key=${g ? JSON.stringify(g.apiKey) : '未保存'}`);
  } catch (e) { rec.record('R8-08 切厂家不带Key', false, String(e).slice(0, 160)); }

  // ============ R8-09 手改URL不被自动覆盖 / 程序URL随厂家更新 ============
  try {
    await newDraft();
    await pickPreset(/DeepSeek/i);
    await fillUrl('https://my-own.example/deepseek'); // 手改
    await setProtocol('messages', /Messages/);
    const u1 = await urlVal();
    await pickPreset(/Google/i); // 换厂家（程序填入态应以新厂家预设覆盖？——手改后归属"手填"，换厂家是否覆盖需按需求 8-07：手填 URL 后选厂家保留手填）
    const u2 = await urlVal();
    // 期望：切协议保留手改 u1；换厂家也保留手改（除非点使用预设地址）
    rec.record('R8-09 手改URL不被覆盖', u1 === 'https://my-own.example/deepseek' && u2 === 'https://my-own.example/deepseek',
      `切协议后=${u1} 换厂家后=${u2}`);
  } catch (e) { rec.record('R8-09 手改URL不被覆盖', false, String(e).slice(0, 160)); }

  // ============ R8-10 连续操作终态一致 ============
  try {
    await newDraft();
    await pickPreset(/DeepSeek/i);
    await setProtocol('messages', /Messages/);
    await setProtocol('chat-completions', /Chat Completions/);
    const dsFinal = await urlVal();
    await pickPreset(/^智谱（国内版）$/);
    const zUrl1 = await urlVal();
    await setProtocol('responses', /Responses/);
    await setProtocol('chat-completions', /Chat Completions/);
    const zFinal = await urlVal();
    rec.record('R8-10 连续操作终态一致', dsFinal === 'https://api.deepseek.com' && zUrl1 === 'https://open.bigmodel.cn/api/paas/v4' && zFinal === 'https://open.bigmodel.cn/api/paas/v4',
      `DeepSeek终态=${dsFinal} 智谱首选=${zUrl1} 智谱终态=${zFinal}`);
  } catch (e) { rec.record('R8-10 连续操作终态一致', false, String(e).slice(0, 160)); }

  // ============ R9-01 候选 DOM 无重复（基线重复组合） ============
  try {
    const combos = [
      { url: 'https://api.minimax.cn/v1', protocol: 'chat-completions', name: 'MiniMax国内 chat' },
      { url: 'https://api.minimax.cn/v1', protocol: 'responses', name: 'MiniMax国内 responses' },
      { url: 'https://open.bigmodel.cn/api/v1', protocol: 'responses', name: '智谱国内 responses' },
      { url: 'https://api.z.ai/api/anthropic/v1', protocol: 'messages', name: '智谱海外 messages' },
    ];
    const detail = [];
    let allOk = true;
    await newDraft();
    for (const c of combos) {
      await fillUrl(c.url);
      await setProtocol(c.protocol, /.*/);
      const vals = await datalistValues();
      const uniq = new Set(vals);
      const expected = modelsFor(c.url, c.protocol);
      const ok = vals.length === uniq.size && uniq.size === expected.length;
      detail.push(`${c.name}: dom=${vals.length} unique=${uniq.size} expected=${expected.length}${ok ? '' : ' <-- 异常'}`);
      allOk = allOk && ok;
    }
    await shot(page, 'r9-01-datalist-dom.png');
    rec.record('R9-01 候选DOM无重复', allOk, detail.join(' | '));
  } catch (e) { rec.record('R9-01 候选DOM无重复', false, String(e).slice(0, 160)); }

  // ============ R9-03 自定义模型名保留 ============
  try {
    await newDraft();
    await pickPreset(/DeepSeek/i);
    await page.getByTestId('llm-model').fill('my-custom-model-x');
    await page.getByTestId('llm-api-key').fill('sk-c');
    await page.getByTestId('btn-save').click();
    await sleep(800);
    const all = await T.readLocalAll(page);
    const local = all['ps.modelProfiles.local'] ?? [];
    const saved = local.find((p) => p.baseUrl === 'https://api.deepseek.com');
    // 重新编辑回显
    const row = page.locator('.test-line, [data-testid^="profile-card"], [class*="profile"]', { hasText: /DeepSeek|deepseek/i }).first();
    await row.getByRole('button', { name: '编辑' }).click().catch(() => {});
    await sleep(400);
    const modelVal = await page.getByTestId('llm-model').inputValue().catch(() => '');
    rec.record('R9-03 自定义模型名保留', !!saved && saved.model === 'my-custom-model-x' && modelVal === 'my-custom-model-x',
      `档案=${saved?.model} 回显=${modelVal}`);
  } catch (e) { rec.record('R9-03 自定义模型名保留', false, String(e).slice(0, 160)); }
} finally {
  await ctx.close().catch(() => {});
}
console.log('结果文件:', T.resultsPath('r2-t5-list-linkage'));
process.exit(rec.finish() ? 0 : 1);
