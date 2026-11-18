// 顺序执行两份 vite 配置：content（单文件 IIFE，先清空 dist）→ 主构建（追加）
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const npxCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';

function run(cfg) {
  const r = spawnSync(npxCmd, ['vite', 'build', '--config', cfg], {
    cwd: root,
    stdio: 'inherit',
    shell: true,
  });
  if (r.status !== 0) {
    console.error(`build failed: ${cfg}`);
    process.exit(r.status ?? 1);
  }
}

run('vite.content.config.ts');
run('vite.config.ts');
console.log(`build ok: ${process.env.PS_DIST ?? 'dist-migration'}/`);
