// vite `?raw` 导入的类型声明（content 域内使用；构建期由 vite 原生支持）
declare module '*?raw' {
  const content: string;
  export default content;
}
