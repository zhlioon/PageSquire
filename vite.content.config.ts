import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import preact from '@preact/preset-vite';

// content script 单独构建：单文件 IIFE，不能 import 任何 chunk
const root = import.meta.dirname;
// 迁移期默认输出 dist-migration，避免覆盖日常运行版 dist（ego lite 加载的就是 dist）。
// 需要构建日常版时显式 PS_DIST=dist。
const outDir = process.env.PS_DIST ?? 'dist-migration';

export default defineConfig({
  plugins: [preact()],
  build: {
    outDir,
    emptyOutDir: true,
    target: 'chrome120',
    cssCodeSplit: false,
    rollupOptions: {
      input: resolve(root, 'src/content/index.tsx'),
      output: {
        format: 'iife',
        entryFileNames: 'content.js',
        inlineDynamicImports: true,
      },
    },
  },
});
