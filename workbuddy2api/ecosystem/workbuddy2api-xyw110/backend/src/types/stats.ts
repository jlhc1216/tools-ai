/** API Key 调用统计相关类型 */

export interface UsageEntry {
  credentialId: string;
  credentialName: string;
  model: string;
  /** 成功调用次数 */
  callCount: number;
  /** 失败调用次数 */
  failCount: number;
  /** 错误类型 -> 次数 */
  errorTypes: Record<string, number>;
  /** 估算 prompt token（累计） */
  promptTokens: number;
  /** 估算 completion token（累计） */
  completionTokens: number;
  /** 延迟累计（ms，成功+失败），用于算平均 */
  latencySumMs: number;
  /** 最大延迟（ms） */
  latencyMaxMs: number;
  /** 估算成本（元，累计） */
  cost: number;
}

/** 按天聚合（所有凭证+模型合计） */
export interface DailyUsage {
  /** YYYY-MM-DD（本地时区） */
  date: string;
  callCount: number;
  failCount: number;
  promptTokens: number;
  completionTokens: number;
  cost: number;
  /** 延迟累计（ms，成功+失败） */
  latencySumMs: number;
  /** 最大延迟（ms） */
  latencyMaxMs: number;
  /** 错误类型 -> 次数 */
  errorTypes: Record<string, number>;
}

/** 按月聚合（由 daily 日桶派生，所有凭证+模型合计） */
export interface MonthlyUsage {
  /** YYYY-MM */
  month: string;
  callCount: number;
  failCount: number;
  promptTokens: number;
  completionTokens: number;
  cost: number;
  latencySumMs: number;
  latencyMaxMs: number;
  errorTypes: Record<string, number>;
}

/** 时间范围过滤（YYYY-MM-DD，含端点；缺省不过滤） */
export interface DateRange {
  start?: string;
  end?: string;
}

export interface UsageStatsSummary {
  totalCalls: number;
  totalFails: number;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalCost: number;
  /** 平均延迟（ms），无样本时为 0 */
  avgLatencyMs: number;
}

export interface UsageStatsSnapshot {
  entries: Record<string, UsageEntry>; // key = `${credentialId}:${model}`
  daily: Record<string, DailyUsage>; // key = YYYY-MM-DD
  updatedAt: string;
}

export interface UsageStatsResponse {
  entries: UsageEntry[];
  daily: DailyUsage[];
  monthly: MonthlyUsage[];
  summary: UsageStatsSummary;
  updatedAt: string;
}
