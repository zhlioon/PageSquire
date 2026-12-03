// R4 套件 t2：F2 新建配置默认启用——边界矩阵与保存回执（F2-01~08）
// 对应 CHECKLIST：F2-01（已有使用中新建切换）、F2-02（编辑不变）、F2-03（校验失败）、
//                F2-04（权限警告分支）、F2-05（零配置）、F2-06/07（同步两态）、F2-08（回执）
import * as T from './lib-r4.mjs';

const rec = T.makeRecorder('r4-t2-default-active');
const sleep = T.sleep;

/** 空表单新建并保存一份配置（返回填写值）。
 *  0.4.4：新建态不渲染「配置名称」（自动命名=模型名），name 参数不再生效，
 *  调用方以模型名定位档案（参数保留仅为兼容既有调用点签名） */
async function saveNew(page, { name, model, url, key = 'sk-qa-t2' }) {
  await page.getByTestId('llm-base-url').fill(url);
  await T.modelInput(page).fill(model);
  await page.getByTestId('llm-api-key').fill(key);
  await page.getByTestId('btn-save').click();
  await sleep(900);
}

const ctx = await T.launchR4();
try {
  const extId = await T.getExtId(ctx);
  const page = await T.openOptions(ctx, extId);

  // ===== 前置：跳过向导到常规页 =====
  try {
    await page.getByTestId('opt-wizard').waitFor({ timeout: 8000 });
    await page.getByTestId('btn-wizard-skip-llm').click();
    await page.getByTestId('btn-wizard-skip-rest').click();
    await page.getByTestId('btn-wizard-finish').click();
  } catch { /* 已完成向导则直接落地 */ }
  await page.getByTestId('llm-base-url').waitFor({ timeout: 8000 });

  const mockA = await T.startLlmMock({ mode: 'ok' });
  const mockB = await T.startLlmMock({ mode: 'ok' });

  // ===== F2-01 前置：种 A（active）+ B（非使用中，均 local 域）=====
  await T.clearModelStorage(page);
  await T.seedWizardDone(page);
  await T.seedProfiles(
    page,
    [
      { id: 'r4-a', name: 'T2配置A', provider: '自定义', protocol: 'chat-completions', baseUrl: mockA.url, apiKey: 'sk-qa-a', model: 'm-a' },
      { id: 'r4-b', name: 'T2配置B', provider: '自定义', protocol: 'chat-completions', baseUrl: mockB.url, apiKey: 'sk-qa-b', model: 'm-b' },
    ],
    { activeId: 'r4-a' },
  );
  await T.reloadAndWait(page);

  // ===== F2-01 + F2-08a：已有使用中 A + 新建 C → 切到 C；徽标移动；回执体现切换 =====
  try {
    await saveNew(page, { name: 'T2配置C', model: 'm-c', url: mockB.url, key: 'sk-qa-c' });
    const st = await T.readModelState(page);
    const c = st.profiles.find((p) => p.name === 'm-c'); // 0.4.4：自动命名=模型名
    const switched = st.profiles.length === 3 && !!c && st.meta.activeId === c.id;
    // 卡片徽标移动：C 有「使用中」、A 无
    const badge = await page.evaluate(() => {
      const cards = [...document.querySelectorAll('[data-testid="profile-card"]')];
      const findBadge = (nameRe) => {
        const card = cards.find((el) => nameRe.test(el.textContent ?? ''));
        return !!card && !!card.querySelector('[data-testid="profile-active"]');
      };
      return { cBadge: findBadge(/m-c/), aBadge: findBadge(/T2配置A/) };
    });
    rec.record(
      'F2-01 已有使用中A + 新建C → 切到C（徽标移动）',
      switched && badge.cBadge && !badge.aBadge,
      `档案=${st.profiles.length} activeId=${st.meta.activeId} C存在=${!!c} C徽标=${badge.cBadge} A徽标=${badge.aBadge}`,
    );
    await T.shot(page, 'f2-01-switch-to-new.png');
    // F2-08a 新建回执明确体现已切换（读保存条回执本体 .settings-savebar .status）
    const receipt = await T.savebarReceipt(page);
    const receiptOk = /已保存/.test(receipt) && /(使用中|切换)/.test(receipt) && /m-c/.test(receipt);
    rec.record(
      'F2-08a 新建保存回执体现已切换',
      receiptOk,
      `回执=${JSON.stringify(receipt.slice(0, 200))}`,
    );
  } catch (e) {
    rec.record('F2-01 已有使用中A + 新建C → 切到C（徽标移动）', false, String(e).slice(0, 200));
    rec.record('F2-08a 新建保存回执体现已切换', false, String(e).slice(0, 200));
  }

  // ===== F2-02 + F2-08b：编辑已有配置 A 保存 → 使用状态不变（相对断言：activeId 与编辑前一致）；回执无切换语义 =====
  try {
    // F2-01 后 active=C；编辑的是非使用中的 A——无论编辑对象是否使用中，保存后 activeId 都不得变化
    const before = (await T.readModelState(page)).meta.activeId;
    const cardA = T.profileCard(page, /T2配置A/);
    await cardA.getByRole('button', { name: /^编辑$/ }).click();
    await sleep(400);
    await T.modelInput(page).fill('m-a-edited');
    await page.getByTestId('btn-save').click();
    await sleep(900);
    const st = await T.readModelState(page);
    const a = st.profiles.find((p) => p.id === 'r4-a');
    const unchanged = st.meta.activeId === before && st.profiles.length === 3 && a?.model === 'm-a-edited';
    rec.record(
      'F2-02 编辑已有配置保存 → 使用状态不变',
      unchanged,
      `编辑前activeId=${before} 编辑后=${st.meta.activeId} 档案=${st.profiles.length} A模型=${a?.model}`,
    );
    // F2-08b 编辑回执无切换语义（读保存条回执本体）
    const receipt = await T.savebarReceipt(page);
    const receiptOk = /已保存/.test(receipt) && !/(切换|使用中「)/.test(receipt);
    rec.record('F2-08b 编辑保存回执无切换语义', receiptOk, `回执=${JSON.stringify(receipt.slice(0, 160))}`);
  } catch (e) {
    rec.record('F2-02 编辑已有配置保存 → 使用状态不变', false, String(e).slice(0, 200));
    rec.record('F2-08b 编辑保存回执无切换语义', false, String(e).slice(0, 200));
  }

  // ===== F2-02b（负责人补充口径）：删除当前使用中配置后编辑另一份保存 → 编辑路径完全不动使用状态 =====
  // R3 及更早实现会在无使用中配置时兜底启用（persistSettings 原 activeId 兜底分支），
  // 本轮行为收严：启用=显式切换或新建。按新口径验，报告中标注为行为变化。
  try {
    // 动态找当前使用中配置并删除（卡片确认层）
    const st0 = await T.readModelState(page);
    const activeP = st0.profiles.find((p) => p.id === st0.meta.activeId);
    if (!activeP) throw new Error('前置失败：无使用中配置');
    const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const cardActive = T.profileCard(page, new RegExp(escRe(activeP.name)));
    await cardActive.getByRole('button', { name: /^删除$/ }).click();
    await sleep(300);
    await page.getByTestId('profile-delete-confirm').click();
    await sleep(900);
    const stDel = await T.readModelState(page);
    if (stDel.profiles.length !== 2 || stDel.meta.activeId) throw new Error(`前置失败：删除后档案=${stDel.profiles.length} activeId=${JSON.stringify(stDel.meta.activeId)}`);
    // 编辑 B 改字段保存
    const cardB = T.profileCard(page, /T2配置B/);
    await cardB.getByRole('button', { name: /^编辑$/ }).click();
    await sleep(400);
    await T.modelInput(page).fill('m-b-tighten');
    await page.getByTestId('btn-save').click();
    await sleep(900);
    const st = await T.readModelState(page);
    const b = st.profiles.find((p) => p.id === 'r4-b');
    const tightened = st.profiles.length === 2 && !st.meta.activeId && b?.model === 'm-b-tighten';
    rec.record(
      'F2-02b 编辑路径完全不动使用状态（无使用中时编辑保存不兜底启用）',
      tightened,
      `档案=${st.profiles.length} activeId=${JSON.stringify(st.meta.activeId)} B模型=${b?.model}`,
    );
    // 恢复使用状态供后续用例使用（显式切换回一份）
    const cardRest = T.profileCard(page, /T2配置B/);
    await cardRest.getByRole('button', { name: /^切换$/ }).click();
    await sleep(700);
  } catch (e) {
    rec.record('F2-02b 编辑路径完全不动使用状态（无使用中时编辑保存不兜底启用）', false, String(e).slice(0, 200));
  }

  // ===== F2-03：新建校验失败（模型名留空）→ 不启用不新建 =====
  try {
    // 记录点保存前基线（相对断言用）
    const beforeState = await T.readModelState(page);
    const beforeSave = { count: beforeState.profiles.length, activeId: beforeState.meta.activeId };
    // 回新建态：点「添加模型配置」（刚保存过无 dirty）
    await page.getByRole('button', { name: /添加模型配置/ }).click();
    await sleep(400);
    await page.getByTestId('llm-base-url').fill(mockA.url);
    await page.getByTestId('llm-api-key').fill('sk-qa-t2-x');
    // 模型名留空
    await page.getByTestId('btn-save').click();
    await sleep(900);
    const errs = await page.evaluate(() =>
      Array.from(document.querySelectorAll('.field-error')).map((e) => (e.textContent ?? '').trim()).filter(Boolean),
    );
    const st = await T.readModelState(page);
    // 相对断言：校验失败 → 档案数与 activeId 均不变（与点保存前一致），且目标配置不存在
    const blocked =
      errs.length >= 1 &&
      st.profiles.length === beforeSave.count &&
      !st.profiles.some((p) => p.model === '') && // 0.4.4：原按名称判不存在，改按空模型名（名称字段已移除）
      st.meta.activeId === beforeSave.activeId;
    rec.record(
      'F2-03 新建校验失败 → 不启用不新建',
      blocked,
      `错误=${JSON.stringify(errs).slice(0, 120)} 档案 ${beforeSave.count}→${st.profiles.length} activeId ${beforeSave.activeId}→${st.meta.activeId}`,
    );
  } catch (e) {
    rec.record('F2-03 新建校验失败 → 不启用不新建', false, String(e).slice(0, 200));
  }

  // ===== F2-04：新建成功但权限被拒（警告分支）→ 启用 + 回执如实含两件事 =====
  try {
    // 表单补上模型名，URL 换为非预设域名（权限申请无人应答/被拒，实现按未授予继续保存）
    await T.modelInput(page).fill('m-warn');
    await page.getByTestId('llm-base-url').fill('https://r4-warn.example.com/v1');
    await sleep(200);
    // 域名守卫会清空上一服务的 key——重新填，保证权限分支被触发
    await page.getByTestId('llm-api-key').fill('sk-qa-warn');
    await page.getByTestId('btn-save').click();
    // 权限分支：无头下 request 立即拒绝或 10s 超时，最长等 16s
    const receipt = await T.waitSaveResult(page, /已保存|失败/, 16000);
    const st = await T.readModelState(page);
    const hit = st.profiles.find((p) => p.model === 'm-warn'); // 0.4.4：自动命名=模型名
    const enabled = !!hit && st.meta.activeId === hit.id;
    const receiptOk = /已保存/.test(receipt) && /(未授予|权限)/.test(receipt);
    rec.record(
      'F2-04 权限警告分支 → 保存成功仍启用 + 回执含两件事',
      enabled && receiptOk,
      `启用=${enabled}（activeId=${st.meta.activeId}） 回执=${JSON.stringify(receipt.slice(0, 200))}`,
    );
    await T.shot(page, 'f2-04-warn-branch.png');
  } catch (e) {
    rec.record('F2-04 权限警告分支 → 保存成功仍启用 + 回执含两件事', false, String(e).slice(0, 200));
  }

  // ===== F2-05：无任何配置时新建 → 启用（原语义保持）=====
  try {
    await T.clearModelStorage(page);
    await T.seedWizardDone(page);
    await T.reloadAndWait(page);
    const st0 = await T.readModelState(page);
    if (st0.profiles.length !== 0) throw new Error('前置失败：应为 0 档案，实际 ' + st0.profiles.length);
    await saveNew(page, { name: 'T2首份配置', model: 'm-first', url: mockA.url, key: 'sk-qa-first' });
    const st = await T.readModelState(page);
    const hit = st.profiles.find((p) => p.name === 'm-first'); // 0.4.4
    rec.record(
      'F2-05 零配置新建 → 启用',
      st.profiles.length === 1 && !!hit && st.meta.activeId === hit.id,
      `档案=${st.profiles.length} activeId=${st.meta.activeId}`,
    );
  } catch (e) {
    rec.record('F2-05 零配置新建 → 启用', false, String(e).slice(0, 200));
  }

  // ===== F2-06：同步关闭态新建启用（独立场景：seed local 档案，meta.sync=false）=====
  try {
    await T.clearModelStorage(page);
    await T.seedWizardDone(page);
    await T.seedProfiles(
      page,
      [{ id: 'r4-off-a', name: 'T2关同步原有', provider: '自定义', protocol: 'chat-completions', baseUrl: mockA.url, apiKey: 'sk-qa-offa', model: 'm-offa' }],
      { activeId: 'r4-off-a' },
    );
    await T.reloadAndWait(page);
    const box = page.getByRole('checkbox').first();
    const syncChecked = await box.isChecked().catch(() => null);
    if (syncChecked !== false) throw new Error('前置失败：同步开关应为关闭，实际 ' + syncChecked);
    await saveNew(page, { name: 'T2关同步新建', model: 'm-sync-off', url: mockB.url, key: 'sk-qa-off' });
    const st = await T.readModelState(page);
    const hit = st.profiles.find((p) => p.name === 'm-sync-off'); // 0.4.4
    const inLocal = st.local.some((p) => p.name === 'm-sync-off');
    rec.record(
      'F2-06 同步关闭态新建启用正常',
      !!hit && st.meta.activeId === hit.id && inLocal && st.meta.sync === false,
      `activeId=${st.meta.activeId} 落local=${inLocal} meta.sync=${st.meta.sync}`,
    );
  } catch (e) {
    rec.record('F2-06 同步关闭态新建启用正常', false, String(e).slice(0, 200));
  }

  // ===== F2-07：同步开启态新建启用（C 落 sync 域）=====
  try {
    await T.clearModelStorage(page);
    await T.seedWizardDone(page);
    await T.seedProfilesSync(
      page,
      [{ id: 'r4-sync-a', name: 'T2同步A', provider: '自定义', protocol: 'chat-completions', baseUrl: mockA.url, apiKey: 'sk-qa-sa', model: 'm-sa' }],
      { activeId: 'r4-sync-a' },
    );
    await T.reloadAndWait(page);
    const box = page.getByRole('checkbox').first();
    const syncChecked = await box.isChecked().catch(() => null);
    if (syncChecked !== true) throw new Error('前置失败：同步开关应为开启，实际 ' + syncChecked);
    await saveNew(page, { name: 'T2开同步新建', model: 'm-sync-on', url: mockB.url, key: 'sk-qa-on' });
    await sleep(500); // sync 域写入限速余量
    const st = await T.readModelState(page);
    const hit = st.profiles.find((p) => p.name === 'm-sync-on'); // 0.4.4
    const inSync = st.syncEntries.some((p) => p.name === 'm-sync-on');
    rec.record(
      'F2-07 同步开启态新建启用正常',
      !!hit && st.meta.activeId === hit.id && inSync && st.meta.sync === true,
      `activeId=${st.meta.activeId} 落sync=${inSync} meta.sync=${st.meta.sync}`,
    );
  } catch (e) {
    rec.record('F2-07 同步开启态新建启用正常', false, String(e).slice(0, 200));
  }

  await mockA.close();
  await mockB.close();
} finally {
  await ctx.close().catch(() => {});
}
const ok = rec.finish();
process.exit(ok ? 0 : 1);
