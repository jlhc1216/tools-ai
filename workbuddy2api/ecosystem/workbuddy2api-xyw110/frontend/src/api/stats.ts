import { apiClient } from "./client";
import type { UsageStatsResponse } from "./types";

/** GET /admin/stats/usage（支持 start/end 范围筛选，格式 YYYY-MM-DD） */
export async function fetchUsageStats(params?: {
  start?: string;
  end?: string;
}): Promise<UsageStatsResponse> {
  const res = await apiClient.get<UsageStatsResponse>("/admin/stats/usage", {
    params,
  });
  return res.data;
}
