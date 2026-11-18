import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import preact from '@preact/preset-vite';

// 主构建：background / options / popup / offscreen（ES 模块，允许共享 chunk）
const root = import.meta.dirname;
// 迁移期默认输出 dist-migration，与 vite.content.config.ts 保持同一 PS_DIST 口径
const outDir = process.env.PS_DIST ?? 'dist-migration';

export default defineConfig({
  plugins: [preact()],
  build: {
    outDir,
    emptyOutDir: false, // 顺序构建：content 构建已清空目录
    target: 'chrome120',
    modulePreload: false,
    rollupOptions: {
      input: {
        background: resolve(root, 'src/background/index.ts'),
        offscreen: resolve(root, 'offscreen.html'),
        options: resolve(root, 'options.html'),
        popup: resolve(root, 'popup.html'),
      },
      output: {
        format: 'es',
        entryFileNames: (chunk) =>
          chunk.name === 'background' ? 'background.js' : 'assets/[name]-[hash].js',
        chunkFileNames: 'assets/chunk-[hash].js',
        assetFileNames: 'assets/[name]-[hash][extname]',
      },
    },
  },
});
