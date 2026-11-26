// R5 套件 t4：E 回归（r4 语义不回退）+ D3 验证角标保留 + E5 双尺寸溢出。
// 对应 CHECKLIST：E1（新建即启用）、E2（编辑保存不改使用状态）、E3（卡片测试）、
//                E4（候选下拉：排前 / 匹配 N 项 / 无匹配提示）、E5（1280×900 与 390×844 无溢出）、
//                D3（验证角标「✓ 已验证」保留未误删）。
import * as T from './lib-r5.mjs';

const rec = T.makeRecorder('r5-t4-regression');
const sleep = T.sleep;

const ctx = await T.launchR5();
try {
  const extId = await T.getExtId(ctx);
  const page = await T.openOptions(ctx, extId);
  const mockA = await T.startLlmMock({ mode: 'ok' });
  const mockB = await T.startLlmMock({ mode: 'ok' });

  // 前置：完成向导（跳过）→ 清存储 → 种 local 域 A（active）/ B（指向 mockB）→ 重载
  await page.getByTestId('btn-wizard-skip-llm').click();
  await page.getByTestId('btn-wizard-skip-rest').click();
  await page.getByTestId('btn-wizard-finish').click();
  await sleep(600);
  await T.clearModelStorage(page);
  await T.seedWizardDone(page);
  await T.seedProfiles(
    page,
    [
      { id: 'r5-ea', name: 'R5回归A', provider: '自定义', protocol: 'chat-completions', baseUrl: mockA.url, apiKey: 'sk-qa-ea', model: 'e-a' },
      { id: 'r5-eb', name: 'R5回归B', provider: '自定义', protocol: 'chat-completions', baseUrl: mockB.url, apiKey: 'sk-qa-eb', model: 'e-b' },
    ],
    { activeId: 'r5-ea' },
  );
  await T.reloadAndWait(page);

  // ===== E1：新建即启用（r4 F2 语义保持）=====
  try {
    const r = await T.saveNewProfile(page, { name: 'R5回归C', model: 'e-c1', url: mockA.url, key: 'sk-qa-c' });
    const st = await T.readModelState(page);
    const c = st.profiles.find((p) => p.name === 'R5回归C');
    const badge = await page.evaluate(() => {
      const card = [...document.querySelectorAll('[data-testid="profile-card"]')]
        .find((el) => /R5回归C/.test(el.textContent ?? ''));
      return !!card && !!card.querySelector('[data-testid="profile-active"]');
    });
    const ok = /已保存/.test(r) && st.profiles.length === 3 && !!c
      && st.meta.activeId === c.id && badge;
    rec.record('E1 新建即启用（activeId 切到新配置 + 徽标）', ok,
      `回执=${JSON.stringify(r.slice(0, 100))} 档案=${st.profiles.length} activeId=${st.meta.activeId} C徽标=${badge}`);
    await T.shot(page, 'e1-new-active.png');
  } catch (e) {
    rec.record('E1 新建即启用（activeId 切到新配置 + 徽标）', false, String(e).slice(0, 200));
  }

  // ===== E2：编辑保存不改使用状态 =====
  try {
    const cardB = T.profileCard(page, /R5回归B/);
    await cardB.getByRole('button', { name: /^编辑$/ }).click();
    await sleep(400);
    await T.modelInput(page).fill('e-b1');
    const r = await T.clickSaveAndWait(page);
    await sleep(600);
    const st = await T.readModelState(page);
    const b = st.profiles.find((p) => p.id === 'r5-eb');
    const ok = /已保存/.test(r) && !/保存失败|已在其他设备修改/.test(r)
      && st.meta.activeId === st.profiles.find((p) => p.name === 'R5回归C')?.id
      && b?.model === 'e-b1';
    rec.record('E2 编辑保存不改使用状态', ok,
      `回执=${JSON.stringify(r.slice(0, 120))} activeId=${st.meta.activeId} B模型=${b?.model}`);
  } catch (e) {
    rec.record('E2 编辑保存不改使用状态', false, String(e).slice(0, 200));
  }

  // ===== E3：卡片测试（不动使用状态与表单）=====
  try {
    const beforeUrl = await page.getByTestId('llm-base-url').inputValue();
    const beforeActive = (await T.readModelState(page)).meta.activeId;
    const cardB = T.profileCard(page, /R5回归B/);
    await cardB.getByRole('button', { name: /^测试$/ }).click();
    await page.getByTestId('profile-card-test-result').waitFor({ timeout: 12000 });
    await sleep(400);
    const result = ((await page.getByTestId('profile-card-test-result').textContent()) ?? '').trim();
    const afterUrl = await page.getByTestId('llm-base-url').inputValue();
    const afterActive = (await T.readModelState(page)).meta.activeId;
    const ok = result.length > 0 && !/失败|无法|未授予/.test(result)
      && beforeUrl === afterUrl && beforeActive === afterActive;
    rec.record('E3 卡片测试正常（就地结果、不动使用状态与表单）', ok,
      `结果=${JSON.stringify(result.slice(0, 120))} activeId ${beforeActive}→${afterActive} URL不变=${beforeUrl === afterUrl}`);
    await T.shot(page, 'e3-card-test.png');
  } catch (e) {
    rec.record('E3 卡片测试正常（就地结果、不动使用状态与表单）', false, String(e).slice(0, 200));
  }

  // ===== D3：验证角标「✓ 已验证」保留（表单当前为 B 编辑态，指向 mockB ok）=====
  try {
    await page.getByTestId('btn-llm-test').click();
    await page.getByTestId('llm-test-result').waitFor({ timeout: 12000 });
    await sleep(400);
    const chip = ((await page.getByTestId('verify-llm').textContent({ timeout: 4000 }).catch(() => '')) ?? '').trim();
    const ok = chip.includes('✓') && chip.includes('已验证');
    rec.record('D3 验证角标「✓ 已验证」保留未误删', ok,
      `chip=${JSON.stringify(chip.slice(0, 120))}`);
    await T.shot(page, 'd3-verify-chip.png');
  } catch (e) {
    rec.record('D3 验证角标「✓ 已验证」保留未误删', false, String(e).slice(0, 200));
  }

  // ===== E4：候选下拉（排前 / 匹配 N 项 / 无匹配提示）=====
  try {
    // 动态基准：MiniMax（国内版）chat-completions 预设
    const presets = T.loadPresets();
    const mm = presets.find((p) => p.provider === 'MiniMax' && /国内/.test(p.label) && p.protocol === 'chat-completions');
    if (!mm) throw new Error('未找到 MiniMax 国内 chat-completions 预设');
    await page.getByTestId('llm-base-url').fill(mm.baseUrl);
    await sleep(300);
    // ① 命中排前：输入全部候选共有的品牌前缀
    const broadHit = mm.models[0].split('-')[0]; // 如 MiniMax
    await T.modelInput(page).fill(broadHit);
    let list = await T.ensurePopOpen(page);
    let opts = await T.readOptions(list);
    const hitIdx = opts.findIndex((o) => o.toLowerCase().includes(broadHit.toLowerCase()));
    const rankedOk = hitIdx >= 0 && opts.length > 0
      && opts.slice(0, hitIdx).every((o) => !o.toLowerCase().includes(broadHit.toLowerCase()));
    rec.record('E4-1 命中项排前（未命中项不前插）', rankedOk,
      `输入=${broadHit} 候选=${JSON.stringify(opts.slice(0, 8))}`);
    await T.shot(page, 'e4-1-ranked.png');
    // ② 匹配 N 项分区：输入完整长名 → 唯一命中（选一个非其他项子串的模型名）
    const unique = mm.models.find((m) => mm.models.filter((x) => x.toLowerCase().includes(m.toLowerCase())).length === 1) ?? mm.models[mm.models.length - 1];
    await T.modelInput(page).fill(unique);
    await sleep(400);
    list = await T.ensurePopOpen(page);
    const listText = (await list.textContent()) ?? '';
    const matchCount = mm.models.filter((x) => x.toLowerCase().includes(unique.toLowerCase())).length;
    const m = listText.match(/匹配\s*(\d+)\s*项/);
    const sectionOk = !!m && Number(m[1]) === matchCount;
    rec.record('E4-2 匹配 N 项分区提示（数字正确）', sectionOk,
      `输入=${unique} 提示=${JSON.stringify((listText.match(/匹配\s*\d+\s*项/) ?? [''])[0])} 期望N=${matchCount}`);
    // ③ 无匹配提示：输入候选外名称
    await T.modelInput(page).fill('zzz-no-match-xyz');
    await sleep(400);
    list = await T.ensurePopOpen(page);
    const noHit = (await list.textContent()) ?? '';
    const noOk = noHit.includes('直接使用') && noHit.includes('zzz-no-match-xyz');
    rec.record('E4-3 无匹配「将直接使用输入的名称」提示', noOk,
      `提示区文本=${JSON.stringify(noHit.slice(0, 160))}`);
    await T.shot(page, 'e4-3-no-match.png');
  } catch (e) {
    rec.record('E4-1 命中项排前（未命中项不前插）', false, String(e).slice(0, 200));
    rec.record('E4-2 匹配 N 项分区提示（数字正确）', false, String(e).slice(0, 200));
    rec.record('E4-3 无匹配「将直接使用输入的名称」提示', false, String(e).slice(0, 200));
  }

  // ===== E5：双尺寸无溢出（1280×900 与 390×844）=====
  try {
    for (const [w, h, tag] of [[1280, 900, 'e5-desktop'], [390, 844, 'e5-mobile']]) {
      await page.setViewportSize({ width: w, height: h });
      await sleep(500);
      const m = await page.evaluate(() => {
        const bar = document.querySelector('.settings-savebar');
        const barBox = bar ? bar.getBoundingClientRect() : null;
        return {
          scrollW: document.documentElement.scrollWidth,
          innerW: window.innerWidth,
          barVisible: !!barBox && barBox.width > 0 && barBox.bottom <= window.innerHeight + 1,
        };
      });
      const ok = m.scrollW <= m.innerW + 1 && m.barVisible;
      rec.record(`E5 ${w}×${h} 无水平溢出且保存条可达`, ok,
        `scrollWidth=${m.scrollW} innerWidth=${m.innerW} 保存条可见=${m.barVisible}`);
      await T.shotViewport(page, `${tag}.png`);
    }
    await page.setViewportSize({ width: 1280, height: 900 });
  } catch (e) {
    rec.record('E5 双尺寸无溢出', false, String(e).slice(0, 200));
  }

  await mockA.close();
  await mockB.close();
} finally {
  await ctx.close().catch(() => {});
}
const ok = rec.finish();
process.exit(ok ? 0 : 1);
