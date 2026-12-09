import type { ModelLimits } from './types';

// 模型预设目录：数据段由 tools/update-model-presets.mjs 从 models.dev（MIT）生成；
// 标记之外的内容（类型说明与辅助函数）为手写代码，更新数据时必须保留，脚本只替换标记区间。
export type ModelPreset = {
  id: string;
  /** 完整中文标签：按实际来源区分国内/海外/套餐/区域，如「智谱（国内版）」「智谱（海外版）」。
   *  同一来源的多协议预设共用同一 label；厂家列表按 provider+label 去重展示。 */
  label: string;
  name: string;
  provider: string;
  protocol: 'chat-completions' | 'responses' | 'messages';
  baseUrl: string;
  models: string[];
};
// <<GENERATED:MODEL_PRESETS:BEGIN>> 本行到 END 标记之间由 tools/update-model-presets.mjs 生成，勿手改。
export const MODEL_PRESETS: ModelPreset[] = [
  {
    "id": "alibaba-cn:chat-completions:5891aed8",
    "name": "Alibaba (China)",
    "label": "阿里云百炼（国内版）",
    "provider": "阿里云百炼",
    "protocol": "chat-completions",
    "baseUrl": "https://dashscope.aliyuncs.com/compatible-mode/v1",
    "models": [
      "MiniMax-M2.5",
      "MiniMax/MiniMax-M2.7",
      "deepseek-r1-distill-llama-70b",
      "deepseek-r1-distill-qwen-1-5b",
      "deepseek-v3.2",
      "deepseek-v4-flash-0731",
      "deepseek-v4-pro",
      "deepseek-v4-pro-0813",
      "deepseek-v4.1-flash",
      "deepseek-v4.1-flash-1017",
      "glm-5",
      "glm-5.1",
      "glm-5.2",
      "glm-5.3",
      "glm-5.3-prime",
      "kimi-k2.5",
      "kimi-k2.6",
      "kimi-k2.7-code",
      "kimi-k3",
      "kimi-k3.1-pro",
      "kimi-k3.1-pro-prime",
      "kimi/kimi-k2.5",
      "qwen-deep-research",
      "qwen-doc-turbo",
      "qwen-flash",
      "qwen-long",
      "qwen-max",
      "qwen-mt-plus",
      "qwen-plus",
      "qwen-plus-character",
      "qwen-vl-ocr",
      "qwen3-coder-flash",
      "qwen3-omni-flash",
      "qwen3-vl-plus",
      "qwen3.5-122b-a10b",
      "qwen3.5-27b",
      "qwen3.5-35b-a3b",
      "qwen3.5-flash",
      "qwen3.6-27b",
      "qwen3.6-35b-a3b",
      "qwen3.6-flash",
      "qwen3.6-plus",
      "qwen3.7-flash",
      "qwen3.7-max",
      "qwen3.7-plus",
      "qwen3.8-2.4t-a95b",
      "qwen3.8-27b",
      "qwen3.8-flash",
      "qwen3.8-max",
      "qwen3.8-max-0902",
      "qwen3.8-omni-flash",
      "qwen4-max",
      "siliconflow/deepseek-r1-0528",
      "siliconflow/deepseek-v3-0324",
      "siliconflow/deepseek-v3.1-terminus",
      "siliconflow/deepseek-v3.2",
      "tongyi-intent-detect-v3"
    ]
  },
  {
    "id": "alibaba-cn:messages:15fa1120",
    "name": "Alibaba (China)",
    "label": "阿里云百炼（国内版）",
    "provider": "阿里云百炼",
    "protocol": "messages",
    "baseUrl": "https://dashscope.aliyuncs.com/apps/anthropic/v1",
    "models": [
      "MiniMax-M2.5",
      "deepseek-v4-flash-0731",
      "deepseek-v4-pro",
      "deepseek-v4-pro-0813",
      "deepseek-v4.1-flash",
      "deepseek-v4.1-flash-1017",
      "glm-5",
      "glm-5.1",
      "glm-5.2",
      "glm-5.3",
      "glm-5.3-prime",
      "kimi-k2.5",
      "kimi-k2.6",
      "kimi-k2.7-code",
      "kimi-k3",
      "kimi-k3.1-pro",
      "kimi-k3.1-pro-prime",
      "qwen-flash",
      "qwen-max",
      "qwen-plus",
      "qwen3-coder-flash",
      "qwen3-omni-flash",
      "qwen3-vl-plus",
      "qwen3.5-122b-a10b",
      "qwen3.5-27b",
      "qwen3.5-35b-a3b",
      "qwen3.5-flash",
      "qwen3.6-27b",
      "qwen3.6-35b-a3b",
      "qwen3.6-flash",
      "qwen3.6-plus",
      "qwen3.7-flash",
      "qwen3.7-max",
      "qwen3.7-plus",
      "qwen3.8-2.4t-a95b",
      "qwen3.8-27b",
      "qwen3.8-flash",
      "qwen3.8-max",
      "qwen3.8-max-0902",
      "qwen3.8-omni-flash",
      "qwen4-max"
    ]
  },
  {
    "id": "alibaba-cn:responses:5891aed8",
    "name": "Alibaba (China)",
    "label": "阿里云百炼（国内版）",
    "provider": "阿里云百炼",
    "protocol": "responses",
    "baseUrl": "https://dashscope.aliyuncs.com/compatible-mode/v1",
    "models": [
      "deepseek-v4-flash-0731",
      "deepseek-v4-pro",
      "deepseek-v4-pro-0813",
      "deepseek-v4.1-flash",
      "deepseek-v4.1-flash-1017",
      "glm-5.2",
      "glm-5.3",
      "glm-5.3-prime",
      "kimi-k3",
      "kimi-k3.1-pro",
      "kimi-k3.1-pro-prime",
      "qwen-flash",
      "qwen-plus",
      "qwen3-coder-flash",
      "qwen3.5-122b-a10b",
      "qwen3.5-27b",
      "qwen3.5-35b-a3b",
      "qwen3.5-flash",
      "qwen3.6-35b-a3b",
      "qwen3.6-flash",
      "qwen3.6-plus",
      "qwen3.7-flash",
      "qwen3.7-max",
      "qwen3.7-plus",
      "qwen3.8-2.4t-a95b",
      "qwen3.8-27b",
      "qwen3.8-flash",
      "qwen3.8-max",
      "qwen3.8-max-0902",
      "qwen3.8-omni-flash",
      "qwen4-max"
    ]
  },
  {
    "id": "alibaba-coding-plan-cn:chat-completions:dcb4dbf1",
    "name": "Alibaba Coding Plan (China)",
    "label": "阿里云百炼（国内版·Coding 套餐）",
    "provider": "阿里云百炼",
    "protocol": "chat-completions",
    "baseUrl": "https://coding.dashscope.aliyuncs.com/v1",
    "models": [
      "MiniMax-M2.5",
      "glm-5",
      "kimi-k2.5",
      "qwen3.6-plus",
      "qwen3.7-plus"
    ]
  },
  {
    "id": "alibaba-coding-plan-cn:messages:b82e91e0",
    "name": "Alibaba Coding Plan (China)",
    "label": "阿里云百炼（国内版·Coding 套餐）",
    "provider": "阿里云百炼",
    "protocol": "messages",
    "baseUrl": "https://coding.dashscope.aliyuncs.com/apps/anthropic/v1",
    "models": [
      "MiniMax-M2.5",
      "glm-5",
      "kimi-k2.5",
      "qwen3.6-plus",
      "qwen3.7-plus"
    ]
  },
  {
    "id": "alibaba-coding-plan:chat-completions:2a631eae",
    "name": "Alibaba Coding Plan",
    "label": "阿里云百炼（国际版·Coding 套餐）",
    "provider": "阿里云百炼",
    "protocol": "chat-completions",
    "baseUrl": "https://coding-intl.dashscope.aliyuncs.com/v1",
    "models": [
      "MiniMax-M2.5",
      "glm-5",
      "kimi-k2.5",
      "qwen3.6-plus",
      "qwen3.7-plus"
    ]
  },
  {
    "id": "alibaba-coding-plan:messages:8a8fc81d",
    "name": "Alibaba Coding Plan",
    "label": "阿里云百炼（国际版·Coding 套餐）",
    "provider": "阿里云百炼",
    "protocol": "messages",
    "baseUrl": "https://coding-intl.dashscope.aliyuncs.com/apps/anthropic/v1",
    "models": [
      "MiniMax-M2.5",
      "glm-5",
      "kimi-k2.5",
      "qwen3.6-plus",
      "qwen3.7-plus"
    ]
  },
  {
    "id": "alibaba-token-plan-cn:chat-completions:989d3503",
    "name": "Alibaba Token Plan (China)",
    "label": "阿里云百炼（国内版·Token 套餐）",
    "provider": "阿里云百炼",
    "protocol": "chat-completions",
    "baseUrl": "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
    "models": [
      "MiniMax-M2.5",
      "deepseek-v4-flash-0731",
      "deepseek-v4-pro",
      "deepseek-v4-pro-0813",
      "deepseek-v4.1-flash",
      "deepseek-v4.1-flash-1017",
      "glm-5",
      "glm-5.1",
      "glm-5.2",
      "glm-5.3",
      "kimi-k2.5",
      "kimi-k2.6",
      "kimi-k2.7-code",
      "qwen3.6-flash",
      "qwen3.6-plus",
      "qwen3.7-max",
      "qwen3.7-plus",
      "qwen3.8-flash",
      "qwen3.8-max",
      "qwen4-max",
      "qwen4-max-preview"
    ]
  },
  {
    "id": "alibaba-token-plan-cn:messages:5d59e13e",
    "name": "Alibaba Token Plan (China)",
    "label": "阿里云百炼（国内版·Token 套餐）",
    "provider": "阿里云百炼",
    "protocol": "messages",
    "baseUrl": "https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic/v1",
    "models": [
      "MiniMax-M2.5",
      "deepseek-v4-flash-0731",
      "deepseek-v4-pro",
      "deepseek-v4-pro-0813",
      "deepseek-v4.1-flash",
      "deepseek-v4.1-flash-1017",
      "glm-5",
      "glm-5.1",
      "glm-5.2",
      "glm-5.3",
      "kimi-k2.5",
      "kimi-k2.6",
      "kimi-k2.7-code",
      "qwen3.6-flash",
      "qwen3.6-plus",
      "qwen3.7-max",
      "qwen3.7-plus",
      "qwen3.8-flash",
      "qwen3.8-max",
      "qwen4-max",
      "qwen4-max-preview"
    ]
  },
  {
    "id": "alibaba-token-plan-cn:responses:989d3503",
    "name": "Alibaba Token Plan (China)",
    "label": "阿里云百炼（国内版·Token 套餐）",
    "provider": "阿里云百炼",
    "protocol": "responses",
    "baseUrl": "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
    "models": [
      "deepseek-v4-flash-0731",
      "deepseek-v4-pro",
      "deepseek-v4-pro-0813",
      "deepseek-v4.1-flash",
      "deepseek-v4.1-flash-1017",
      "glm-5.2",
      "glm-5.3",
      "qwen3.6-flash",
      "qwen3.6-plus",
      "qwen3.7-max",
      "qwen3.7-plus",
      "qwen3.8-flash",
      "qwen3.8-max",
      "qwen4-max",
      "qwen4-max-preview"
    ]
  },
  {
    "id": "alibaba-token-plan:chat-completions:6cef59dd",
    "name": "Alibaba Token Plan",
    "label": "阿里云百炼（国际版·Token 套餐）",
    "provider": "阿里云百炼",
    "protocol": "chat-completions",
    "baseUrl": "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1",
    "models": [
      "MiniMax-M2.5",
      "deepseek-v4-flash-0731",
      "deepseek-v4-pro",
      "deepseek-v4-pro-0813",
      "deepseek-v4.1-flash",
      "deepseek-v4.1-flash-1017",
      "glm-5",
      "glm-5.1",
      "glm-5.2",
      "glm-5.3",
      "kimi-k2.5",
      "kimi-k2.6",
      "kimi-k2.7-code",
      "qwen3.6-flash",
      "qwen3.6-plus",
      "qwen3.7-max",
      "qwen3.7-plus",
      "qwen3.8-flash",
      "qwen3.8-max",
      "qwen4-max",
      "qwen4-max-preview"
    ]
  },
  {
    "id": "alibaba-token-plan:messages:65bc1359",
    "name": "Alibaba Token Plan",
    "label": "阿里云百炼（国际版·Token 套餐）",
    "provider": "阿里云百炼",
    "protocol": "messages",
    "baseUrl": "https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic/v1",
    "models": [
      "MiniMax-M2.5",
      "deepseek-v4-flash-0731",
      "deepseek-v4-pro",
      "deepseek-v4-pro-0813",
      "deepseek-v4.1-flash",
      "deepseek-v4.1-flash-1017",
      "glm-5",
      "glm-5.1",
      "glm-5.2",
      "glm-5.3",
      "kimi-k2.5",
      "kimi-k2.6",
      "kimi-k2.7-code",
      "qwen3.6-flash",
      "qwen3.6-plus",
      "qwen3.7-max",
      "qwen3.7-plus",
      "qwen3.8-flash",
      "qwen3.8-max",
      "qwen4-max",
      "qwen4-max-preview"
    ]
  },
  {
    "id": "alibaba-token-plan:responses:6cef59dd",
    "name": "Alibaba Token Plan",
    "label": "阿里云百炼（国际版·Token 套餐）",
    "provider": "阿里云百炼",
    "protocol": "responses",
    "baseUrl": "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1",
    "models": [
      "deepseek-v4-flash-0731",
      "deepseek-v4-pro",
      "deepseek-v4-pro-0813",
      "deepseek-v4.1-flash",
      "deepseek-v4.1-flash-1017",
      "glm-5.2",
      "glm-5.3",
      "qwen3.6-flash",
      "qwen3.6-plus",
      "qwen3.7-max",
      "qwen3.7-plus",
      "qwen3.8-flash",
      "qwen3.8-max",
      "qwen4-max",
      "qwen4-max-preview"
    ]
  },
  {
    "id": "alibaba:chat-completions:e7ce1b2f",
    "name": "Alibaba",
    "label": "阿里云百炼（国际版）",
    "provider": "阿里云百炼",
    "protocol": "chat-completions",
    "baseUrl": "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
    "models": [
      "deepseek-v4-flash-0731",
      "deepseek-v4-pro",
      "deepseek-v4-pro-0813",
      "deepseek-v4.1-flash",
      "deepseek-v4.1-flash-1017",
      "glm-5.1",
      "glm-5.2",
      "glm-5.3",
      "glm-5.3-prime",
      "kimi-k2.7-code",
      "kimi-k3",
      "kimi-k3.1-pro",
      "kimi-k3.1-pro-prime",
      "qwen-flash",
      "qwen-max",
      "qwen-mt-plus",
      "qwen-plus",
      "qwen-plus-character-ja",
      "qwen-vl-ocr",
      "qwen3-coder-flash",
      "qwen3-omni-flash",
      "qwen3-vl-plus",
      "qwen3.5-122b-a10b",
      "qwen3.5-27b",
      "qwen3.5-35b-a3b",
      "qwen3.5-flash",
      "qwen3.6-27b",
      "qwen3.6-35b-a3b",
      "qwen3.6-flash",
      "qwen3.6-plus",
      "qwen3.7-flash",
      "qwen3.7-max",
      "qwen3.7-plus",
      "qwen3.8-2.4t-a95b",
      "qwen3.8-27b",
      "qwen3.8-flash",
      "qwen3.8-max",
      "qwen3.8-max-0902",
      "qwen3.8-omni-flash",
      "qwen4-max"
    ]
  },
  {
    "id": "alibaba:messages:fb661126",
    "name": "Alibaba",
    "label": "阿里云百炼（国际版）",
    "provider": "阿里云百炼",
    "protocol": "messages",
    "baseUrl": "https://dashscope-intl.aliyuncs.com/apps/anthropic/v1",
    "models": [
      "deepseek-v4-flash-0731",
      "deepseek-v4-pro",
      "deepseek-v4-pro-0813",
      "deepseek-v4.1-flash",
      "deepseek-v4.1-flash-1017",
      "glm-5.1",
      "glm-5.2",
      "glm-5.3",
      "glm-5.3-prime",
      "kimi-k2.7-code",
      "kimi-k3",
      "kimi-k3.1-pro",
      "kimi-k3.1-pro-prime",
      "qwen-flash",
      "qwen-max",
      "qwen-plus",
      "qwen3-coder-flash",
      "qwen3-omni-flash",
      "qwen3-vl-plus",
      "qwen3.5-122b-a10b",
      "qwen3.5-27b",
      "qwen3.5-35b-a3b",
      "qwen3.5-flash",
      "qwen3.6-27b",
      "qwen3.6-35b-a3b",
      "qwen3.6-flash",
      "qwen3.6-plus",
      "qwen3.7-flash",
      "qwen3.7-max",
      "qwen3.7-plus",
      "qwen3.8-2.4t-a95b",
      "qwen3.8-27b",
      "qwen3.8-flash",
      "qwen3.8-max",
      "qwen3.8-max-0902",
      "qwen3.8-omni-flash",
      "qwen4-max"
    ]
  },
  {
    "id": "alibaba:responses:e7ce1b2f",
    "name": "Alibaba",
    "label": "阿里云百炼（国际版）",
    "provider": "阿里云百炼",
    "protocol": "responses",
    "baseUrl": "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
    "models": [
      "deepseek-v4-flash-0731",
      "deepseek-v4-pro",
      "deepseek-v4-pro-0813",
      "deepseek-v4.1-flash",
      "deepseek-v4.1-flash-1017",
      "glm-5.2",
      "glm-5.3",
      "glm-5.3-prime",
      "kimi-k3",
      "kimi-k3.1-pro",
      "kimi-k3.1-pro-prime",
      "qwen-flash",
      "qwen-plus",
      "qwen3-coder-flash",
      "qwen3.5-122b-a10b",
      "qwen3.5-27b",
      "qwen3.5-35b-a3b",
      "qwen3.5-flash",
      "qwen3.6-35b-a3b",
      "qwen3.6-flash",
      "qwen3.6-plus",
      "qwen3.7-flash",
      "qwen3.7-max",
      "qwen3.7-plus",
      "qwen3.8-2.4t-a95b",
      "qwen3.8-27b",
      "qwen3.8-flash",
      "qwen3.8-max",
      "qwen3.8-max-0902",
      "qwen3.8-omni-flash",
      "qwen4-max"
    ]
  },
  {
    "id": "anthropic:chat-completions:3ce36528",
    "name": "Anthropic",
    "label": "Anthropic",
    "provider": "Anthropic",
    "protocol": "chat-completions",
    "baseUrl": "https://api.anthropic.com/v1",
    "models": [
      "claude-fable-5",
      "claude-fable-5-1",
      "claude-fable-5-2",
      "claude-haiku-4-5",
      "claude-haiku-4-5-20251001",
      "claude-haiku-5-5",
      "claude-opus-4-6",
      "claude-opus-4-7",
      "claude-opus-4-8",
      "claude-opus-5",
      "claude-opus-5-5",
      "claude-sonnet-4-6",
      "claude-sonnet-5",
      "claude-sonnet-5-5"
    ]
  },
  {
    "id": "anthropic:messages:3ce36528",
    "name": "Anthropic",
    "label": "Anthropic",
    "provider": "Anthropic",
    "protocol": "messages",
    "baseUrl": "https://api.anthropic.com/v1",
    "models": [
      "claude-fable-5",
      "claude-fable-5-1",
      "claude-fable-5-2",
      "claude-haiku-4-5",
      "claude-haiku-4-5-20251001",
      "claude-haiku-5-5",
      "claude-opus-4-6",
      "claude-opus-4-7",
      "claude-opus-4-8",
      "claude-opus-5",
      "claude-opus-5-5",
      "claude-sonnet-4-6",
      "claude-sonnet-5",
      "claude-sonnet-5-5"
    ]
  },
  {
    "id": "deepseek:chat-completions:a34e2a47",
    "name": "DeepSeek",
    "label": "DeepSeek（官方）",
    "provider": "DeepSeek",
    "protocol": "chat-completions",
    "baseUrl": "https://api.deepseek.com",
    "models": [
      "deepseek-flash",
      "deepseek-v4-pro"
    ]
  },
  {
    "id": "deepseek:messages:38be6316",
    "name": "DeepSeek",
    "label": "DeepSeek（官方）",
    "provider": "DeepSeek",
    "protocol": "messages",
    "baseUrl": "https://api.deepseek.com/anthropic/v1",
    "models": [
      "deepseek-flash",
      "deepseek-v4-pro"
    ]
  },
  {
    "id": "deepseek:responses:a34e2a47",
    "name": "DeepSeek",
    "label": "DeepSeek（官方）",
    "provider": "DeepSeek",
    "protocol": "responses",
    "baseUrl": "https://api.deepseek.com",
    "models": [
      "deepseek-flash",
      "deepseek-v4-pro"
    ]
  },
  {
    "id": "google:chat-completions:e42d6fd4",
    "name": "Google",
    "label": "Google",
    "provider": "Google",
    "protocol": "chat-completions",
    "baseUrl": "https://generativelanguage.googleapis.com/v1beta/openai",
    "models": [
      "gemini-2.5-flash-lite",
      "gemini-3-flash-preview",
      "gemini-3.1-pro-preview",
      "gemini-3.1-pro-preview-customtools",
      "gemini-3.5-flash-lite",
      "gemini-3.6-flash",
      "gemini-3.8-flash",
      "gemini-4-argon",
      "gemini-4-carbon",
      "gemini-4-hydrogen",
      "gemini-4-neon",
      "gemini-flash-latest",
      "gemini-flash-lite-latest",
      "gemini-pro-latest",
      "gemini-robotics-er-2-preview",
      "gemma-4-26b-a4b-it",
      "gemma-4-31b-it"
    ]
  },
  {
    "id": "kimi-code-plan-cn:chat-completions:f5acde8b",
    "name": "Kimi For Coding (kimi.com)",
    "label": "Kimi（国内版·Coding 套餐）",
    "provider": "Kimi / Moonshot",
    "protocol": "chat-completions",
    "baseUrl": "https://api.kimi.com/coding/v1",
    "models": [
      "k3",
      "k3-256k",
      "k3.1-pro",
      "k3.1-pro-highspeed",
      "kimi-for-coding",
      "kimi-for-coding-highspeed"
    ]
  },
  {
    "id": "kimi-code-plan-cn:messages:f5acde8b",
    "name": "Kimi For Coding (kimi.com)",
    "label": "Kimi（国内版·Coding 套餐）",
    "provider": "Kimi / Moonshot",
    "protocol": "messages",
    "baseUrl": "https://api.kimi.com/coding/v1",
    "models": [
      "k3",
      "k3-256k",
      "k3.1-pro",
      "k3.1-pro-highspeed",
      "kimi-for-coding",
      "kimi-for-coding-highspeed"
    ]
  },
  {
    "id": "kimi-code-plan-cn:responses:f5acde8b",
    "name": "Kimi For Coding (kimi.com)",
    "label": "Kimi（国内版·Coding 套餐）",
    "provider": "Kimi / Moonshot",
    "protocol": "responses",
    "baseUrl": "https://api.kimi.com/coding/v1",
    "models": [
      "k3",
      "k3-256k",
      "k3.1-pro",
      "k3.1-pro-highspeed",
      "kimi-for-coding",
      "kimi-for-coding-highspeed"
    ]
  },
  {
    "id": "kimi-code-plan-global:chat-completions:48de74d6",
    "name": "Kimi For Coding (kimi.ai)",
    "label": "Kimi（海外版·Coding 套餐）",
    "provider": "Kimi / Moonshot",
    "protocol": "chat-completions",
    "baseUrl": "https://api.kimi.ai/coding/v1",
    "models": [
      "k3",
      "k3-256k",
      "k3.1-pro",
      "k3.1-pro-highspeed",
      "kimi-for-coding",
      "kimi-for-coding-highspeed"
    ]
  },
  {
    "id": "kimi-code-plan-global:messages:48de74d6",
    "name": "Kimi For Coding (kimi.ai)",
    "label": "Kimi（海外版·Coding 套餐）",
    "provider": "Kimi / Moonshot",
    "protocol": "messages",
    "baseUrl": "https://api.kimi.ai/coding/v1",
    "models": [
      "k3",
      "k3-256k",
      "k3.1-pro",
      "k3.1-pro-highspeed",
      "kimi-for-coding",
      "kimi-for-coding-highspeed"
    ]
  },
  {
    "id": "kimi-code-plan-global:responses:48de74d6",
    "name": "Kimi For Coding (kimi.ai)",
    "label": "Kimi（海外版·Coding 套餐）",
    "provider": "Kimi / Moonshot",
    "protocol": "responses",
    "baseUrl": "https://api.kimi.ai/coding/v1",
    "models": [
      "k3",
      "k3-256k",
      "k3.1-pro",
      "k3.1-pro-highspeed",
      "kimi-for-coding",
      "kimi-for-coding-highspeed"
    ]
  },
  {
    "id": "minimax-cn-coding-plan:chat-completions:f187eb1f",
    "name": "MiniMax Token Plan (minimax.cn)",
    "label": "MiniMax（国内版·Coding 套餐）",
    "provider": "MiniMax",
    "protocol": "chat-completions",
    "baseUrl": "https://api.minimax.cn/v1",
    "models": [
      "MiniMax-M3",
      "MiniMax-M3.1-Flash"
    ]
  },
  {
    "id": "minimax-cn-coding-plan:messages:2dff21d8",
    "name": "MiniMax Token Plan (minimax.cn)",
    "label": "MiniMax（国内版·Coding 套餐）",
    "provider": "MiniMax",
    "protocol": "messages",
    "baseUrl": "https://api.minimax.cn/anthropic/v1",
    "models": [
      "MiniMax-M3",
      "MiniMax-M3.1-Flash"
    ]
  },
  {
    "id": "minimax-cn-coding-plan:responses:f187eb1f",
    "name": "MiniMax Token Plan (minimax.cn)",
    "label": "MiniMax（国内版·Coding 套餐）",
    "provider": "MiniMax",
    "protocol": "responses",
    "baseUrl": "https://api.minimax.cn/v1",
    "models": [
      "MiniMax-M3",
      "MiniMax-M3.1-Flash"
    ]
  },
  {
    "id": "minimax-cn:chat-completions:f187eb1f",
    "name": "MiniMax (minimax.cn)",
    "label": "MiniMax（国内版）",
    "provider": "MiniMax",
    "protocol": "chat-completions",
    "baseUrl": "https://api.minimax.cn/v1",
    "models": [
      "MiniMax-M3",
      "MiniMax-M3.1-Flash"
    ]
  },
  {
    "id": "minimax-cn:messages:2dff21d8",
    "name": "MiniMax (minimax.cn)",
    "label": "MiniMax（国内版）",
    "provider": "MiniMax",
    "protocol": "messages",
    "baseUrl": "https://api.minimax.cn/anthropic/v1",
    "models": [
      "MiniMax-M3",
      "MiniMax-M3.1-Flash"
    ]
  },
  {
    "id": "minimax-cn:responses:f187eb1f",
    "name": "MiniMax (minimax.cn)",
    "label": "MiniMax（国内版）",
    "provider": "MiniMax",
    "protocol": "responses",
    "baseUrl": "https://api.minimax.cn/v1",
    "models": [
      "MiniMax-M3",
      "MiniMax-M3.1-Flash"
    ]
  },
  {
    "id": "minimax-coding-plan:chat-completions:22a818b6",
    "name": "MiniMax Token Plan (minimax.io)",
    "label": "MiniMax（海外版·Coding 套餐）",
    "provider": "MiniMax",
    "protocol": "chat-completions",
    "baseUrl": "https://api.minimax.io/v1",
    "models": [
      "MiniMax-M3",
      "MiniMax-M3.1-Flash"
    ]
  },
  {
    "id": "minimax-coding-plan:messages:63484f53",
    "name": "MiniMax Token Plan (minimax.io)",
    "label": "MiniMax（海外版·Coding 套餐）",
    "provider": "MiniMax",
    "protocol": "messages",
    "baseUrl": "https://api.minimax.io/anthropic/v1",
    "models": [
      "MiniMax-M3",
      "MiniMax-M3.1-Flash"
    ]
  },
  {
    "id": "minimax-coding-plan:responses:22a818b6",
    "name": "MiniMax Token Plan (minimax.io)",
    "label": "MiniMax（海外版·Coding 套餐）",
    "provider": "MiniMax",
    "protocol": "responses",
    "baseUrl": "https://api.minimax.io/v1",
    "models": [
      "MiniMax-M3",
      "MiniMax-M3.1-Flash"
    ]
  },
  {
    "id": "minimax:chat-completions:22a818b6",
    "name": "MiniMax (minimax.io)",
    "label": "MiniMax（海外版）",
    "provider": "MiniMax",
    "protocol": "chat-completions",
    "baseUrl": "https://api.minimax.io/v1",
    "models": [
      "MiniMax-M3",
      "MiniMax-M3.1-Flash"
    ]
  },
  {
    "id": "minimax:messages:63484f53",
    "name": "MiniMax (minimax.io)",
    "label": "MiniMax（海外版）",
    "provider": "MiniMax",
    "protocol": "messages",
    "baseUrl": "https://api.minimax.io/anthropic/v1",
    "models": [
      "MiniMax-M3",
      "MiniMax-M3.1-Flash"
    ]
  },
  {
    "id": "minimax:responses:22a818b6",
    "name": "MiniMax (minimax.io)",
    "label": "MiniMax（海外版）",
    "provider": "MiniMax",
    "protocol": "responses",
    "baseUrl": "https://api.minimax.io/v1",
    "models": [
      "MiniMax-M3",
      "MiniMax-M3.1-Flash"
    ]
  },
  {
    "id": "moonshotai-cn:chat-completions:882e677d",
    "name": "Moonshot AI (China)",
    "label": "Kimi（国内版）",
    "provider": "Kimi / Moonshot",
    "protocol": "chat-completions",
    "baseUrl": "https://api.moonshot.cn/v1",
    "models": [
      "kimi-k2.6",
      "kimi-k2.7-code",
      "kimi-k2.7-code-highspeed",
      "kimi-k3",
      "kimi-k3.1-pro",
      "kimi-k3.1-pro-highspeed"
    ]
  },
  {
    "id": "moonshotai-cn:messages:77fd5dd9",
    "name": "Moonshot AI (China)",
    "label": "Kimi（国内版）",
    "provider": "Kimi / Moonshot",
    "protocol": "messages",
    "baseUrl": "https://api.moonshot.cn/anthropic/v1",
    "models": [
      "kimi-k2.6",
      "kimi-k2.7-code",
      "kimi-k2.7-code-highspeed",
      "kimi-k3",
      "kimi-k3.1-pro",
      "kimi-k3.1-pro-highspeed"
    ]
  },
  {
    "id": "moonshotai-cn:responses:882e677d",
    "name": "Moonshot AI (China)",
    "label": "Kimi（国内版）",
    "provider": "Kimi / Moonshot",
    "protocol": "responses",
    "baseUrl": "https://api.moonshot.cn/v1",
    "models": [
      "kimi-k2.6",
      "kimi-k2.7-code",
      "kimi-k2.7-code-highspeed",
      "kimi-k3",
      "kimi-k3.1-pro",
      "kimi-k3.1-pro-highspeed"
    ]
  },
  {
    "id": "moonshotai:chat-completions:1e7762e4",
    "name": "Moonshot AI",
    "label": "Kimi（海外版）",
    "provider": "Kimi / Moonshot",
    "protocol": "chat-completions",
    "baseUrl": "https://api.moonshot.ai/v1",
    "models": [
      "kimi-k2.6",
      "kimi-k2.7-code",
      "kimi-k2.7-code-highspeed",
      "kimi-k3",
      "kimi-k3.1-pro",
      "kimi-k3.1-pro-highspeed"
    ]
  },
  {
    "id": "moonshotai:messages:89abba37",
    "name": "Moonshot AI",
    "label": "Kimi（海外版）",
    "provider": "Kimi / Moonshot",
    "protocol": "messages",
    "baseUrl": "https://api.moonshot.ai/anthropic/v1",
    "models": [
      "kimi-k2.6",
      "kimi-k2.7-code",
      "kimi-k2.7-code-highspeed",
      "kimi-k3",
      "kimi-k3.1-pro",
      "kimi-k3.1-pro-highspeed"
    ]
  },
  {
    "id": "moonshotai:responses:1e7762e4",
    "name": "Moonshot AI",
    "label": "Kimi（海外版）",
    "provider": "Kimi / Moonshot",
    "protocol": "responses",
    "baseUrl": "https://api.moonshot.ai/v1",
    "models": [
      "kimi-k2.6",
      "kimi-k2.7-code",
      "kimi-k2.7-code-highspeed",
      "kimi-k3",
      "kimi-k3.1-pro",
      "kimi-k3.1-pro-highspeed"
    ]
  },
  {
    "id": "openai:chat-completions:d9617135",
    "name": "OpenAI",
    "label": "OpenAI",
    "provider": "OpenAI",
    "protocol": "chat-completions",
    "baseUrl": "https://api.openai.com/v1",
    "models": [
      "chat-latest",
      "gpt-5-search-api",
      "gpt-5.2",
      "gpt-5.4",
      "gpt-5.4-mini",
      "gpt-5.5",
      "gpt-5.6",
      "gpt-5.6-luna",
      "gpt-5.6-sol",
      "gpt-5.6-terra",
      "gpt-6-astra",
      "gpt-6-luna",
      "gpt-6-sol",
      "gpt-6.1-sol",
      "gpt-6.1-terra",
      "gpt-6.2-astra",
      "gpt-6.2-sol",
      "gpt-audio-1.5"
    ]
  },
  {
    "id": "openai:responses:d9617135",
    "name": "OpenAI",
    "label": "OpenAI",
    "provider": "OpenAI",
    "protocol": "responses",
    "baseUrl": "https://api.openai.com/v1",
    "models": [
      "chat-latest",
      "gpt-5.2",
      "gpt-5.2-pro",
      "gpt-5.4",
      "gpt-5.4-mini",
      "gpt-5.4-pro",
      "gpt-5.5",
      "gpt-5.5-pro",
      "gpt-5.6",
      "gpt-5.6-cyber",
      "gpt-5.6-luna",
      "gpt-5.6-sol",
      "gpt-5.6-terra",
      "gpt-6-astra",
      "gpt-6-cyber",
      "gpt-6-luna",
      "gpt-6-sol",
      "gpt-6.1-sol",
      "gpt-6.1-terra",
      "gpt-6.2-astra",
      "gpt-6.2-sol",
      "gpt-daybreak-blue-latest",
      "gpt-daybreak-red-latest"
    ]
  },
  {
    "id": "stepfun-ai-step-plan:chat-completions:9aee3812",
    "name": "StepFun Step Plan (Global)",
    "label": "阶跃星辰（海外版·Step 套餐）",
    "provider": "阶跃星辰",
    "protocol": "chat-completions",
    "baseUrl": "https://api.stepfun.ai/step_plan/v1",
    "models": [
      "step-3.5-flash",
      "step-3.5-flash-2603",
      "step-3.7-flash",
      "step-5-preview"
    ]
  },
  {
    "id": "stepfun-ai:chat-completions:476fbab7",
    "name": "StepFun (Global)",
    "label": "阶跃星辰（海外版）",
    "provider": "阶跃星辰",
    "protocol": "chat-completions",
    "baseUrl": "https://api.stepfun.ai/v1",
    "models": [
      "step-1o-turbo-vision",
      "step-3.5-flash",
      "step-3.5-flash-2603",
      "step-3.7-flash",
      "step-5-preview",
      "stepaudio-2.5-chat"
    ]
  },
  {
    "id": "stepfun-ai:messages:476fbab7",
    "name": "StepFun (Global)",
    "label": "阶跃星辰（海外版）",
    "provider": "阶跃星辰",
    "protocol": "messages",
    "baseUrl": "https://api.stepfun.ai/v1",
    "models": [
      "step-3.5-flash",
      "step-3.5-flash-2603",
      "step-3.7-flash",
      "step-5-preview"
    ]
  },
  {
    "id": "stepfun-ai:responses:476fbab7",
    "name": "StepFun (Global)",
    "label": "阶跃星辰（海外版）",
    "provider": "阶跃星辰",
    "protocol": "responses",
    "baseUrl": "https://api.stepfun.ai/v1",
    "models": [
      "step-3.7-flash",
      "step-5-preview"
    ]
  },
  {
    "id": "stepfun-step-plan:chat-completions:fdf3dbb3",
    "name": "StepFun Step Plan (China)",
    "label": "阶跃星辰（国内版·Step 套餐）",
    "provider": "阶跃星辰",
    "protocol": "chat-completions",
    "baseUrl": "https://api.stepfun.com/step_plan/v1",
    "models": [
      "step-3.5-flash",
      "step-3.5-flash-2603",
      "step-3.7-flash",
      "step-5-preview",
      "step-router-v1",
      "stepaudio-2.5-chat"
    ]
  },
  {
    "id": "stepfun-step-plan:messages:fdf3dbb3",
    "name": "StepFun Step Plan (China)",
    "label": "阶跃星辰（国内版·Step 套餐）",
    "provider": "阶跃星辰",
    "protocol": "messages",
    "baseUrl": "https://api.stepfun.com/step_plan/v1",
    "models": [
      "step-3.5-flash",
      "step-3.5-flash-2603",
      "step-3.7-flash",
      "step-5-preview",
      "step-router-v1"
    ]
  },
  {
    "id": "stepfun:chat-completions:40df8f6f",
    "name": "StepFun (China)",
    "label": "阶跃星辰（国内版）",
    "provider": "阶跃星辰",
    "protocol": "chat-completions",
    "baseUrl": "https://api.stepfun.com/v1",
    "models": [
      "step-1o-turbo-vision",
      "step-3.5-flash",
      "step-3.5-flash-2603",
      "step-3.7-flash",
      "step-5-preview",
      "stepaudio-2.5-chat"
    ]
  },
  {
    "id": "stepfun:messages:40df8f6f",
    "name": "StepFun (China)",
    "label": "阶跃星辰（国内版）",
    "provider": "阶跃星辰",
    "protocol": "messages",
    "baseUrl": "https://api.stepfun.com/v1",
    "models": [
      "step-3.5-flash",
      "step-3.5-flash-2603",
      "step-3.7-flash",
      "step-5-preview"
    ]
  },
  {
    "id": "stepfun:responses:40df8f6f",
    "name": "StepFun (China)",
    "label": "阶跃星辰（国内版）",
    "provider": "阶跃星辰",
    "protocol": "responses",
    "baseUrl": "https://api.stepfun.com/v1",
    "models": [
      "step-3.7-flash",
      "step-5-preview"
    ]
  },
  {
    "id": "tencent-coding-plan:chat-completions:2f02f6b2",
    "name": "Tencent Coding Plan (China)",
    "label": "腾讯 TokenHub（Coding 套餐）",
    "provider": "腾讯 TokenHub",
    "protocol": "chat-completions",
    "baseUrl": "https://api.lkeap.cloud.tencent.com/coding/v3",
    "models": [
      "tc-code-latest"
    ]
  },
  {
    "id": "tencent-token-plan:chat-completions:66bf396b",
    "name": "Tencent Token Plan",
    "label": "腾讯 TokenHub（Token 套餐）",
    "provider": "腾讯 TokenHub",
    "protocol": "chat-completions",
    "baseUrl": "https://tokenhub.tencentmaas.com/plan/v3",
    "models": [
      "deepseek-v4-pro-0813",
      "deepseek-v4.1-flash-1017",
      "deepseek/deepseek-flash",
      "deepseek/deepseek-v4-pro",
      "glm-5-2",
      "glm-5-3",
      "glm-5.2",
      "glm-5.3",
      "glm-5.3-flash",
      "hy3",
      "hy3-202608",
      "hy4",
      "hy4-flash",
      "kimi-k2.7-code",
      "kimi-k3",
      "mimo-v2.6-flash",
      "minimax-m-3-0",
      "minimax-m3"
    ]
  },
  {
    "id": "tencent-tokenhub:chat-completions:55d8daa7",
    "name": "Tencent TokenHub",
    "label": "腾讯 TokenHub",
    "provider": "腾讯 TokenHub",
    "protocol": "chat-completions",
    "baseUrl": "https://tokenhub.tencentmaas.com/v1",
    "models": [
      "deepseek-v4-pro",
      "deepseek-v4-pro-0813",
      "deepseek-v4.1-flash",
      "deepseek-v4.1-flash-1017",
      "deepseek/deepseek-flash",
      "deepseek/deepseek-v4-pro",
      "glm-5.2",
      "glm-5.3",
      "glm-5.3-flash",
      "hy3",
      "hy4",
      "hy4-flash",
      "kimi-k2.6",
      "kimi-k2.7-code",
      "kimi-k2.7-code-highspeed",
      "kimi-k2.8-preview",
      "kimi-k3",
      "kimi-k3.1-pro",
      "mimo-v2.6-flash",
      "mimo-v2.6-pro",
      "minimax-m3",
      "minimax-m3.1-flash",
      "step-5-preview"
    ]
  },
  {
    "id": "volcengine-coding-plan:chat-completions:778a3597",
    "name": "Volcengine Ark Coding Plan",
    "label": "火山方舟（国内版·Coding 套餐）",
    "provider": "火山方舟",
    "protocol": "chat-completions",
    "baseUrl": "https://ark.cn-beijing.volces.com/api/coding/v3",
    "models": [
      "deepseek-v4-flash",
      "deepseek-v4-pro",
      "deepseek-v4.1-flash",
      "deepseek-v4.1-flash-economy",
      "doubao-seed-2.0-mini",
      "doubao-seed-2.1-lite",
      "doubao-seed-2.1-pro",
      "doubao-seed-evolving",
      "glm-5.3",
      "glm-5.3-flash",
      "kimi-k2.8-preview",
      "kimi-k3.1-pro"
    ]
  },
  {
    "id": "volcengine:chat-completions:cf241555",
    "name": "Volcengine Ark",
    "label": "火山方舟（国内版）",
    "provider": "火山方舟",
    "protocol": "chat-completions",
    "baseUrl": "https://ark.cn-beijing.volces.com/api/v3",
    "models": [
      "deepseek-v4-1-flash-260910",
      "deepseek-v4-1-flash-261017",
      "deepseek-v4-1-flash-economy-261017",
      "deepseek-v4-flash-ga-260731",
      "deepseek-v4-pro-ga-260813",
      "doubao-seed-2-0-lite-260428",
      "doubao-seed-2-0-mini-260428",
      "doubao-seed-2-1-lite-260915",
      "doubao-seed-2-1-pro-260628",
      "doubao-seed-2-1-pro-260915",
      "doubao-seed-2-1-turbo-260628",
      "doubao-seed-character-260628",
      "doubao-seed-evolving",
      "glm-5-2-260617",
      "glm-5-3-flash-260828",
      "kimi-k3-1-pro-261024"
    ]
  },
  {
    "id": "xiaomi-token-plan-ams:chat-completions:79b34dcd",
    "name": "Xiaomi Token Plan (Europe)",
    "label": "小米 MiMo（欧洲·Token 套餐）",
    "provider": "小米 MiMo",
    "protocol": "chat-completions",
    "baseUrl": "https://token-plan-ams.xiaomimimo.com/v1",
    "models": [
      "mimo-v2.6-flash",
      "mimo-v2.6-pro"
    ]
  },
  {
    "id": "xiaomi-token-plan-ams:messages:403ae580",
    "name": "Xiaomi Token Plan (Europe)",
    "label": "小米 MiMo（欧洲·Token 套餐）",
    "provider": "小米 MiMo",
    "protocol": "messages",
    "baseUrl": "https://token-plan-ams.xiaomimimo.com/anthropic/v1",
    "models": [
      "mimo-v2.6-flash",
      "mimo-v2.6-pro"
    ]
  },
  {
    "id": "xiaomi-token-plan-ams:responses:79b34dcd",
    "name": "Xiaomi Token Plan (Europe)",
    "label": "小米 MiMo（欧洲·Token 套餐）",
    "provider": "小米 MiMo",
    "protocol": "responses",
    "baseUrl": "https://token-plan-ams.xiaomimimo.com/v1",
    "models": [
      "mimo-v2.6-flash",
      "mimo-v2.6-pro"
    ]
  },
  {
    "id": "xiaomi-token-plan-cn:chat-completions:8c94a5fc",
    "name": "Xiaomi Token Plan (China)",
    "label": "小米 MiMo（国内·Token 套餐）",
    "provider": "小米 MiMo",
    "protocol": "chat-completions",
    "baseUrl": "https://token-plan-cn.xiaomimimo.com/v1",
    "models": [
      "mimo-v2.6-flash",
      "mimo-v2.6-pro"
    ]
  },
  {
    "id": "xiaomi-token-plan-cn:messages:7a33f68e",
    "name": "Xiaomi Token Plan (China)",
    "label": "小米 MiMo（国内·Token 套餐）",
    "provider": "小米 MiMo",
    "protocol": "messages",
    "baseUrl": "https://token-plan-cn.xiaomimimo.com/anthropic/v1",
    "models": [
      "mimo-v2.6-flash",
      "mimo-v2.6-pro"
    ]
  },
  {
    "id": "xiaomi-token-plan-cn:responses:8c94a5fc",
    "name": "Xiaomi Token Plan (China)",
    "label": "小米 MiMo（国内·Token 套餐）",
    "provider": "小米 MiMo",
    "protocol": "responses",
    "baseUrl": "https://token-plan-cn.xiaomimimo.com/v1",
    "models": [
      "mimo-v2.6-flash",
      "mimo-v2.6-pro"
    ]
  },
  {
    "id": "xiaomi-token-plan-sgp:chat-completions:ca1109f1",
    "name": "Xiaomi Token Plan (Singapore)",
    "label": "小米 MiMo（新加坡·Token 套餐）",
    "provider": "小米 MiMo",
    "protocol": "chat-completions",
    "baseUrl": "https://token-plan-sgp.xiaomimimo.com/v1",
    "models": [
      "mimo-v2.6-flash",
      "mimo-v2.6-pro"
    ]
  },
  {
    "id": "xiaomi-token-plan-sgp:messages:ced62d89",
    "name": "Xiaomi Token Plan (Singapore)",
    "label": "小米 MiMo（新加坡·Token 套餐）",
    "provider": "小米 MiMo",
    "protocol": "messages",
    "baseUrl": "https://token-plan-sgp.xiaomimimo.com/anthropic/v1",
    "models": [
      "mimo-v2.6-flash",
      "mimo-v2.6-pro"
    ]
  },
  {
    "id": "xiaomi-token-plan-sgp:responses:ca1109f1",
    "name": "Xiaomi Token Plan (Singapore)",
    "label": "小米 MiMo（新加坡·Token 套餐）",
    "provider": "小米 MiMo",
    "protocol": "responses",
    "baseUrl": "https://token-plan-sgp.xiaomimimo.com/v1",
    "models": [
      "mimo-v2.6-flash",
      "mimo-v2.6-pro"
    ]
  },
  {
    "id": "xiaomi:chat-completions:e9983887",
    "name": "Xiaomi",
    "label": "小米 MiMo（官方）",
    "provider": "小米 MiMo",
    "protocol": "chat-completions",
    "baseUrl": "https://api.xiaomimimo.com/v1",
    "models": [
      "mimo-v2.6-flash",
      "mimo-v2.6-pro",
      "mimo-v2.6-pro-ultraspeed"
    ]
  },
  {
    "id": "xiaomi:messages:a5737776",
    "name": "Xiaomi",
    "label": "小米 MiMo（官方）",
    "provider": "小米 MiMo",
    "protocol": "messages",
    "baseUrl": "https://api.xiaomimimo.com/anthropic/v1",
    "models": [
      "mimo-v2.6-flash",
      "mimo-v2.6-pro",
      "mimo-v2.6-pro-ultraspeed"
    ]
  },
  {
    "id": "xiaomi:responses:e9983887",
    "name": "Xiaomi",
    "label": "小米 MiMo（官方）",
    "provider": "小米 MiMo",
    "protocol": "responses",
    "baseUrl": "https://api.xiaomimimo.com/v1",
    "models": [
      "mimo-v2.6-flash",
      "mimo-v2.6-pro",
      "mimo-v2.6-pro-ultraspeed"
    ]
  },
  {
    "id": "zai-coding-plan:chat-completions:14334729",
    "name": "Z.AI Coding Plan",
    "label": "智谱（海外版·Coding 套餐）",
    "provider": "智谱 AI",
    "protocol": "chat-completions",
    "baseUrl": "https://api.z.ai/api/coding/paas/v4",
    "models": [
      "glm-5.3",
      "glm-5.3-flash",
      "glm-5.3-highspeed",
      "glm-5.4"
    ]
  },
  {
    "id": "zai-coding-plan:messages:38d7cc14",
    "name": "Z.AI Coding Plan",
    "label": "智谱（海外版·Coding 套餐）",
    "provider": "智谱 AI",
    "protocol": "messages",
    "baseUrl": "https://api.z.ai/api/anthropic/v1",
    "models": [
      "glm-5.3",
      "glm-5.3-flash",
      "glm-5.3-highspeed",
      "glm-5.4"
    ]
  },
  {
    "id": "zai-coding-plan:responses:9aebd544",
    "name": "Z.AI Coding Plan",
    "label": "智谱（海外版·Coding 套餐）",
    "provider": "智谱 AI",
    "protocol": "responses",
    "baseUrl": "https://api.z.ai/api/v1",
    "models": [
      "glm-5.3",
      "glm-5.3-flash",
      "glm-5.3-highspeed",
      "glm-5.4"
    ]
  },
  {
    "id": "zai:chat-completions:b1704202",
    "name": "Z.AI",
    "label": "智谱（海外版）",
    "provider": "智谱 AI",
    "protocol": "chat-completions",
    "baseUrl": "https://api.z.ai/api/paas/v4",
    "models": [
      "glm-4.5",
      "glm-4.5-air",
      "glm-4.5-airx",
      "glm-4.5-flash",
      "glm-4.5-x",
      "glm-4.5v",
      "glm-4.6",
      "glm-4.6v",
      "glm-4.6v-flash",
      "glm-4.6v-flashx",
      "glm-4.7",
      "glm-4.7-flash",
      "glm-4.7-flashx",
      "glm-5",
      "glm-5-turbo",
      "glm-5.1",
      "glm-5.2",
      "glm-5.3",
      "glm-5.3-flash",
      "glm-5.3-flashx",
      "glm-5.3-flashx-legal",
      "glm-5v-turbo"
    ]
  },
  {
    "id": "zai:messages:38d7cc14",
    "name": "Z.AI",
    "label": "智谱（海外版）",
    "provider": "智谱 AI",
    "protocol": "messages",
    "baseUrl": "https://api.z.ai/api/anthropic/v1",
    "models": [
      "glm-4.5",
      "glm-4.5-air",
      "glm-4.5-airx",
      "glm-4.5-flash",
      "glm-4.5-x",
      "glm-4.5v",
      "glm-4.6",
      "glm-4.6v",
      "glm-4.6v-flash",
      "glm-4.6v-flashx",
      "glm-4.7",
      "glm-4.7-flash",
      "glm-4.7-flashx",
      "glm-5",
      "glm-5-turbo",
      "glm-5.1",
      "glm-5.2",
      "glm-5.3",
      "glm-5.3-flash",
      "glm-5.3-flashx",
      "glm-5.3-flashx-legal",
      "glm-5v-turbo"
    ]
  },
  {
    "id": "zai:responses:9aebd544",
    "name": "Z.AI",
    "label": "智谱（海外版）",
    "provider": "智谱 AI",
    "protocol": "responses",
    "baseUrl": "https://api.z.ai/api/v1",
    "models": [
      "glm-4.5",
      "glm-4.5-air",
      "glm-4.5-airx",
      "glm-4.5-flash",
      "glm-4.5-x",
      "glm-4.5v",
      "glm-4.6",
      "glm-4.6v",
      "glm-4.6v-flash",
      "glm-4.6v-flashx",
      "glm-4.7",
      "glm-4.7-flash",
      "glm-4.7-flashx",
      "glm-5",
      "glm-5-turbo",
      "glm-5.1",
      "glm-5.2",
      "glm-5.3",
      "glm-5.3-flash",
      "glm-5.3-flashx",
      "glm-5.3-flashx-legal",
      "glm-5v-turbo"
    ]
  },
  {
    "id": "zhipuai-coding-plan:chat-completions:6bc0b5b5",
    "name": "Zhipu AI Coding Plan",
    "label": "智谱（国内版·Coding 套餐）",
    "provider": "智谱 AI",
    "protocol": "chat-completions",
    "baseUrl": "https://open.bigmodel.cn/api/coding/paas/v4",
    "models": [
      "glm-5.3",
      "glm-5.3-flash",
      "glm-5.3-highspeed",
      "glm-5.4"
    ]
  },
  {
    "id": "zhipuai-coding-plan:messages:4ad443c7",
    "name": "Zhipu AI Coding Plan",
    "label": "智谱（国内版·Coding 套餐）",
    "provider": "智谱 AI",
    "protocol": "messages",
    "baseUrl": "https://open.bigmodel.cn/api/anthropic/v1",
    "models": [
      "glm-5.3",
      "glm-5.3-flash",
      "glm-5.3-highspeed",
      "glm-5.4"
    ]
  },
  {
    "id": "zhipuai-coding-plan:responses:f3b33c2c",
    "name": "Zhipu AI Coding Plan",
    "label": "智谱（国内版·Coding 套餐）",
    "provider": "智谱 AI",
    "protocol": "responses",
    "baseUrl": "https://open.bigmodel.cn/api/v1",
    "models": [
      "glm-5.3",
      "glm-5.3-flash",
      "glm-5.3-highspeed",
      "glm-5.4"
    ]
  },
  {
    "id": "zhipuai:chat-completions:0413b53d",
    "name": "Zhipu AI",
    "label": "智谱（国内版）",
    "provider": "智谱 AI",
    "protocol": "chat-completions",
    "baseUrl": "https://open.bigmodel.cn/api/paas/v4",
    "models": [
      "glm-4.5",
      "glm-4.5-air",
      "glm-4.5-flash",
      "glm-4.5v",
      "glm-4.6",
      "glm-4.6v",
      "glm-4.6v-flash",
      "glm-4.6v-flashx",
      "glm-4.7",
      "glm-4.7-flash",
      "glm-4.7-flashx",
      "glm-5",
      "glm-5-turbo",
      "glm-5.1",
      "glm-5.2",
      "glm-5.3",
      "glm-5.3-flash",
      "glm-5.3-flashx",
      "glm-5.3-flashx-legal",
      "glm-5v-turbo"
    ]
  },
  {
    "id": "zhipuai:messages:4ad443c7",
    "name": "Zhipu AI",
    "label": "智谱（国内版）",
    "provider": "智谱 AI",
    "protocol": "messages",
    "baseUrl": "https://open.bigmodel.cn/api/anthropic/v1",
    "models": [
      "glm-4.5",
      "glm-4.5-air",
      "glm-4.5-flash",
      "glm-4.5v",
      "glm-4.6",
      "glm-4.6v",
      "glm-4.6v-flash",
      "glm-4.6v-flashx",
      "glm-4.7",
      "glm-4.7-flash",
      "glm-4.7-flashx",
      "glm-5",
      "glm-5-turbo",
      "glm-5.1",
      "glm-5.2",
      "glm-5.3",
      "glm-5.3-flash",
      "glm-5.3-flashx",
      "glm-5.3-flashx-legal",
      "glm-5v-turbo"
    ]
  },
  {
    "id": "zhipuai:responses:f3b33c2c",
    "name": "Zhipu AI",
    "label": "智谱（国内版）",
    "provider": "智谱 AI",
    "protocol": "responses",
    "baseUrl": "https://open.bigmodel.cn/api/v1",
    "models": [
      "glm-4.5",
      "glm-4.5-air",
      "glm-4.5-flash",
      "glm-4.5v",
      "glm-4.6",
      "glm-4.6v",
      "glm-4.6v-flash",
      "glm-4.6v-flashx",
      "glm-4.7",
      "glm-4.7-flash",
      "glm-4.7-flashx",
      "glm-5",
      "glm-5-turbo",
      "glm-5.1",
      "glm-5.2",
      "glm-5.3",
      "glm-5.3-flash",
      "glm-5.3-flashx",
      "glm-5.3-flashx-legal",
      "glm-5v-turbo"
    ]
  }
];
// <<GENERATED:MODEL_PRESETS:END>>

// ===================== 以下为手写辅助代码（需求 8），更新脚本只替换上方数据段 =====================

/** URL 规范化规则（matchPresetByUrl 与预设 baseUrl 匹配专用，规则明确固定，不做启发式猜测）：
 *  1. 首尾空白 trim；空串视为无效；
 *  2. 未带协议前缀时补 https://；仅接受 http/https 协议，其余协议视为无效；
 *  3. URL 解析失败视为无效；
 *  4. host 一律转小写；默认端口归一（https 的 443、http 的 80 省略）；
 *  5. 路径去掉末尾斜杠（根路径 "/" 视为无路径）；其余路径原样保留——不补全 /v1 之类后缀，不凭域名改写路径；
 *  6. 查询串与锚点不参与比较（预设 baseUrl 均不含）；
 *  7. 与预设 baseUrl 按同一规则规范化后精确相等（origin+path）才算命中。 */
function normalizeBaseUrl(input: string): string | undefined {
  const trimmed = input.trim();
  if (!trimmed) return undefined;
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let url: URL;
  try { url = new URL(candidate); } catch { return undefined; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
  const port = (url.protocol === 'https:' && url.port === '443') || (url.protocol === 'http:' && url.port === '80') ? '' : url.port;
  const path = url.pathname.replace(/\/+$/, '');
  return `${url.protocol}//${url.hostname.toLowerCase()}${port ? `:${port}` : ''}${path}`;
}

/** 按 URL 识别预设：规范化后与预设 baseUrl 精确匹配（见上方规则）。
 *  - 命中唯一预设时 presets 为 [该预设]；
 *  - 同一入口对应多个套餐（如 MiniMax 国内与国内 Coding 套餐同 URL）时返回全部命中，调用方不得猜测套餐；
 *  - provider 为全部命中共有的厂家（不同厂家不会共用 baseUrl）；
 *  - protocol：命中预设的协议唯一时即该协议；多个协议共用同一 URL 时（如 api.stepfun.ai/v1）取数据序第一个，
 *    此时调用方应以 presets 里的实际协议为准自行决策；
 *  - 未命中或输入无效时返回 undefined。 */
export function matchPresetByUrl(url: string): { provider: string; protocol: ModelPreset['protocol']; presets: ModelPreset[] } | undefined {
  const normalized = normalizeBaseUrl(url);
  if (!normalized) return undefined;
  const presets = MODEL_PRESETS.filter((p) => normalizeBaseUrl(p.baseUrl) === normalized);
  if (!presets.length) return undefined;
  return { provider: presets[0].provider, protocol: presets[0].protocol, presets };
}

/** 仅记录已核实的服务和模型组合（依据：models.dev v2 快照各模型 limit 字段，与预设数据同源）。
 *  代理、未收录模型和不同套餐可单独配置；未收录组合不在此命中，由 resolveChatBudget 保守估算，
 *  用户可在设置页覆盖。 */
const catalogLimits: ReadonlyArray<{
  presetSource: string;
  models: readonly string[];
  limits: ModelLimits;
}> = [
  // https://developers.openai.com/api/docs/models · models.dev providers/openai
  {
    presetSource: 'openai',
    models: ['chat-latest', 'gpt-5.2', 'gpt-5.2-2025-12-11', 'gpt-5.2-pro', 'gpt-5.4-mini', 'gpt-5.6-cyber'],
    limits: { contextWindow: 400_000, maxOutputTokens: 128_000 },
  },
  {
    presetSource: 'openai',
    models: ['gpt-5.4', 'gpt-5.4-2026-03-05', 'gpt-5.4-pro', 'gpt-5.5', 'gpt-5.5-pro', 'gpt-5.6', 'gpt-5.6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-6-astra', 'gpt-6-cyber', 'gpt-6-luna', 'gpt-6-sol', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6.2-astra', 'gpt-6.2-sol'],
    limits: { contextWindow: 1_050_000, maxOutputTokens: 128_000 },
  },
  {
    presetSource: 'openai',
    models: ['gpt-5-search-api'],
    limits: { contextWindow: 200_000, maxOutputTokens: 100_000 },
  },
  {
    presetSource: 'openai',
    models: ['gpt-audio-1.5'],
    limits: { contextWindow: 128_000, maxOutputTokens: 16_384 },
  },
  // https://platform.claude.com/docs/en/models/overview · models.dev providers/anthropic
  {
    presetSource: 'anthropic',
    models: ['claude-fable-5', 'claude-fable-5-1', 'claude-fable-5-2', 'claude-haiku-5-5', 'claude-opus-4-6', 'claude-opus-4-7', 'claude-opus-4-8', 'claude-opus-5', 'claude-opus-5-5', 'claude-sonnet-4-6', 'claude-sonnet-5', 'claude-sonnet-5-5'],
    limits: { contextWindow: 1_000_000, maxOutputTokens: 128_000 },
  },
  {
    presetSource: 'anthropic',
    models: ['claude-sonnet-4-5', 'claude-sonnet-4-5-20250929', 'claude-haiku-4-5', 'claude-haiku-4-5-20251001'],
    limits: { contextWindow: 200_000, maxOutputTokens: 64_000 },
  },
  // https://api-docs.deepseek.com/api/list-models/ and /quick_start/pricing/ · models.dev providers/deepseek
  {
    presetSource: 'deepseek',
    models: ['deepseek-flash', 'deepseek-v4-pro', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp'],
    limits: { contextWindow: 1_048_576, maxOutputTokens: 393_216 },
  },
  // https://models.dev/providers/zhipuai/ 与 /providers/zai/：国内 open.bigmodel.cn 与海外 z.ai
  // 提供同一批 GLM 模型且限值一致，按 presetSource 分开登记以精确命中各自套餐入口。
  {
    presetSource: 'zhipuai',
    models: ['glm-5.2', 'glm-5.3', 'glm-5.3-flash', 'glm-5.3-flashx', 'glm-5.3-flashx-legal', 'glm-5.4'],
    limits: { contextWindow: 1_000_000, maxOutputTokens: 131_072 },
  },
  {
    presetSource: 'zhipuai',
    models: ['glm-4.6', 'glm-4.7', 'glm-4.7-flash', 'glm-4.7-flashx', 'glm-5', 'glm-5-turbo', 'glm-5.1', 'glm-5v-turbo'],
    limits: { contextWindow: 202_752, maxOutputTokens: 131_072 },
  },
  {
    presetSource: 'zhipuai',
    models: ['glm-4.5', 'glm-4.5-air', 'glm-4.5-flash'],
    limits: { contextWindow: 131_072, maxOutputTokens: 98_304 },
  },
  {
    presetSource: 'zhipuai',
    models: ['glm-4.5v'],
    limits: { contextWindow: 64_000, maxOutputTokens: 16_384 },
  },
  {
    presetSource: 'zhipuai',
    models: ['glm-4.6v', 'glm-4.6v-flash', 'glm-4.6v-flashx'],
    limits: { contextWindow: 131_072, maxOutputTokens: 32_768 },
  },
  {
    presetSource: 'zai',
    models: ['glm-5.2', 'glm-5.3', 'glm-5.3-flash', 'glm-5.3-flashx', 'glm-5.3-flashx-legal', 'glm-5.4'],
    limits: { contextWindow: 1_000_000, maxOutputTokens: 131_072 },
  },
  {
    presetSource: 'zai',
    models: ['glm-4.6', 'glm-4.7', 'glm-4.7-flash', 'glm-4.7-flashx', 'glm-5', 'glm-5-turbo', 'glm-5.1', 'glm-5v-turbo'],
    limits: { contextWindow: 202_752, maxOutputTokens: 131_072 },
  },
  {
    presetSource: 'zai',
    models: ['glm-4.5', 'glm-4.5-air', 'glm-4.5-airx', 'glm-4.5-flash', 'glm-4.5-x'],
    limits: { contextWindow: 131_072, maxOutputTokens: 98_304 },
  },
  {
    presetSource: 'zai',
    models: ['glm-4.5v'],
    limits: { contextWindow: 64_000, maxOutputTokens: 16_384 },
  },
  {
    presetSource: 'zai',
    models: ['glm-4.6v', 'glm-4.6v-flash', 'glm-4.6v-flashx'],
    limits: { contextWindow: 131_072, maxOutputTokens: 32_768 },
  },
  // Coding 套餐独立入口（open.bigmodel.cn/api/coding/paas/v4、api.z.ai/api/coding/paas/v4 等）：
  // 套餐内模型与普通版同规格。glm-5.3-highspeed 按海外 Coding 套餐快照记录（1M/131072），
  // 国内 Coding 套餐同模型同规格；未收录的套餐专属模型走保守估算。
  {
    presetSource: 'zhipuai-coding-plan',
    models: ['glm-5.3', 'glm-5.3-flash', 'glm-5.3-highspeed', 'glm-5.4'],
    limits: { contextWindow: 1_000_000, maxOutputTokens: 131_072 },
  },
  {
    presetSource: 'zai-coding-plan',
    models: ['glm-5.3', 'glm-5.3-flash', 'glm-5.3-highspeed', 'glm-5.4'],
    limits: { contextWindow: 1_000_000, maxOutputTokens: 131_072 },
  },
];

export function catalogModelLimits(url: string, protocol: ModelPreset['protocol'], model: string): ModelLimits | undefined {
  const sources = matchPresetByUrl(url)?.presets
    .filter((preset) => preset.protocol === protocol)
    .map((preset) => preset.id.split(':', 1)[0]);
  if (!sources?.length) return undefined;
  return catalogLimits.find((entry) => sources.includes(entry.presetSource) && entry.models.includes(model.trim()))?.limits;
}

/** 该厂家实际支持且已接入的协议去重列表（按数据出现顺序）。 */
export function protocolsForProvider(provider: string): Array<ModelPreset['protocol']> {
  return [...new Set(MODEL_PRESETS.filter((p) => p.provider === provider).map((p) => p.protocol))];
}

/** 指定厂家 + 协议下的全部预设（含不同套餐/区域）。 */
export function presetsFor(provider: string, protocol: ModelPreset['protocol']): ModelPreset[] {
  return MODEL_PRESETS.filter((p) => p.provider === provider && p.protocol === protocol);
}
