import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const url = 'http://127.0.0.1:4381/';
const expected = await readFile(new URL('./index.html', import.meta.url), 'utf8');

async function isReady() {
  let response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(750) });
  } catch {
    return false;
  }
  if (!response.ok || await response.text() !== expected) {
    throw new Error('端口 4381 已由其他服务使用。请直接打开同目录的 index.html 体验原型。');
  }
  return true;
}

async function startHidden(command, args, options = {}) {
  const child = spawn(command, args, {
    detached: true, windowsHide: true, stdio: 'ignore', ...options,
  });
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  child.unref();
}

try {
  let ready = await isReady();
  if (!ready) {
    await startHidden(process.execPath, [fileURLToPath(new URL('./serve.mjs', import.meta.url))], {
      env: { ...process.env, PORT: '4381' },
    });
    for (let attempt = 0; attempt < 30 && !ready; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 100));
      ready = await isReady();
    }
  }
  if (!ready) throw new Error('预览服务未能启动。请直接打开同目录的 index.html 体验原型。');
  console.log(`体验版已就绪：${url}`);
  if (!process.argv.includes('--no-open')) {
    await startHidden('rundll32.exe', ['url.dll,FileProtocolHandler', url]);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
