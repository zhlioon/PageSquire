/** 只把明确的鉴权、配额、模型和路由错误引向设置。临时限流和断网保留重试。 */
export function needsModelSettings(message: string): boolean {
  return /LLM 返回 HTTP (401|402|403|404)\b|尚未授权访问 LLM|LLM Base URL|尚未配置 (?:LLM )?API Key|尚未配置模型名|不支持的模型接口协议|余额不足|资源包不可用|额度不足|insufficient[_ ](?:quota|balance)|invalid[_ ]api[_ ]key|incorrect api key|authentication_error|model[_ ]not[_ ]found|模型(?:不存在|不可用|未开通)|模型名.*(?:无效|错误)|(?:API Key|密钥)(?:无效|错误|验证失败)/i.test(message);
}
