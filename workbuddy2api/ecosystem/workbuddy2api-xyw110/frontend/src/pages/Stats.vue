<script setup lang="ts">
import { ref, computed, watch, onMounted, onBeforeUnmount, nextTick } from "vue";
import { fetchUsageStats } from "../api/stats";
import type { UsageEntry, DailyUsage, MonthlyUsage } from "../api/types";
import { ElMessage } from "element-plus";
import * as echarts from "echarts";

type PeriodRow = {
  period: string;
  callCount: number;
  failCount: number;
  promptTokens: number;
  completionTokens: number;
  cost: number;
  latencySumMs: number;
  latencyMaxMs: number;
};

const loading = ref(false);
const entries = ref<UsageEntry[]>([]);
const daily = ref<DailyUsage[]>([]);
const monthly = ref<MonthlyUsage[]>([]);
const summary = ref({
  totalCalls: 0,
  totalFails: 0,
  totalPromptTokens: 0,
  totalCompletionTokens: 0,
  totalCost: 0,
  avgLatencyMs: 0,
});

const viewMode = ref<"day" | "month">("day");
const dateRange = ref<(string | null)[] | null>(null);

// 当前视图下的周期行（日或月），字段形态一致
const periodRows = computed<PeriodRow[]>(() => {
  const rows = viewMode.value === "day" ? daily.value : monthly.value;
  return rows.map((r) => ({
    period: viewMode.value === "day" ? (r as DailyUsage).date : (r as MonthlyUsage).month,
    callCount: r.callCount,
    failCount: r.failCount,
    promptTokens: r.promptTokens,
    completionTokens: r.completionTokens,
    cost: r.cost,
    latencySumMs: r.latencySumMs,
    latencyMaxMs: r.latencyMaxMs,
  }));
});

// 跟随视图与范围的区间汇总
const derived = computed(() => {
  let callCount = 0;
  let failCount = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let cost = 0;
  let latencySumMs = 0;
  for (const r of periodRows.value) {
    callCount += r.callCount;
    failCount += r.failCount;
    promptTokens += r.promptTokens;
    completionTokens += r.completionTokens;
    cost += r.cost;
    latencySumMs += r.latencySumMs;
  }
  const reqs = callCount + failCount;
  return {
    totalCalls: callCount,
    totalFails: failCount,
    totalTokens: promptTokens + completionTokens,
    totalCost: Number(cost.toFixed(6)),
    avgLatencyMs: reqs > 0 ? Math.round(latencySumMs / reqs) : 0,
  };
});
const derivedFailRate = computed(() => {
  const reqs = derived.value.totalCalls + derived.value.totalFails;
  return reqs > 0
    ? ((derived.value.totalFails / reqs) * 100).toFixed(1) + "%"
    : "0%";
});

const chartEl = ref<HTMLElement | null>(null);
let chart: echarts.ECharts | null = null;

function formatTokens(n: number): string {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + "M";
  if (n >= 1_000) return (n / 1_000).toFixed(1) + "K";
  return String(n);
}
function formatCost(n: number): string {
  if (n >= 1) return "¥" + n.toFixed(2);
  return "¥" + n.toFixed(4);
}
function rowFailRate(r: PeriodRow): string {
  const reqs = r.callCount + r.failCount;
  return reqs > 0 ? ((r.failCount / reqs) * 100).toFixed(1) + "%" : "0%";
}
function rowAvgLatency(r: PeriodRow): number {
  const reqs = r.callCount + r.failCount;
  return reqs > 0 ? Math.round(r.latencySumMs / reqs) : 0;
}

// 底部按 Key/模型 表格的辅助
function avgLatencyOf(e: UsageEntry): number {
  const reqs = e.callCount + e.failCount;
  return reqs > 0 ? Math.round(e.latencySumMs / reqs) : 0;
}
function entryFailRate(e: UsageEntry): string {
  const reqs = e.callCount + e.failCount;
  return reqs > 0 ? ((e.failCount / reqs) * 100).toFixed(1) + "%" : "0%";
}

async function load() {
  loading.value = true;
  try {
    const params: { start?: string; end?: string } = {};
    if (Array.isArray(dateRange.value)) {
      if (dateRange.value[0]) params.start = dateRange.value[0];
      if (dateRange.value[1]) params.end = dateRange.value[1];
    }
    const data = await fetchUsageStats(params);
    entries.value = data.entries;
    daily.value = data.daily;
    monthly.value = data.monthly;
    if (data.summary) summary.value = data.summary;
    await nextTick();
    renderChart();
  } catch (e: any) {
    ElMessage.error(e?.message || "加载统计失败");
  } finally {
    loading.value = false;
  }
}

function renderChart() {
  if (!chartEl.value) return;
  if (!chart) chart = echarts.init(chartEl.value);
  const periods = periodRows.value.map((r) => r.period);
  const calls = periodRows.value.map((r) => r.callCount);
  const fails = periodRows.value.map((r) => r.failCount);
  const costs = periodRows.value.map((r) => Number(r.cost.toFixed(4)));
  chart.setOption({
    tooltip: { trigger: "axis" },
    legend: { data: ["调用量", "失败量", "成本(¥)"] },
    grid: { left: 50, right: 50, top: 40, bottom: 40 },
    xAxis: { type: "category", data: periods, boundaryGap: true },
    yAxis: [
      { type: "value", name: "次数" },
      { type: "value", name: "成本", position: "right" },
    ],
    series: [
      { name: "调用量", type: "bar", data: calls, itemStyle: { color: "#409eff" } },
      { name: "失败量", type: "bar", data: fails, itemStyle: { color: "#f56c6c" } },
      {
        name: "成本(¥)",
        type: "line",
        yAxisIndex: 1,
        data: costs,
        smooth: true,
        itemStyle: { color: "#67c23a" },
      },
    ],
  });
}

function onResize() {
  chart?.resize();
}

watch(viewMode, async () => {
  await nextTick();
  renderChart();
});

onMounted(() => {
  load();
  window.addEventListener("resize", onResize);
});
onBeforeUnmount(() => {
  window.removeEventListener("resize", onResize);
  chart?.dispose();
});
</script>

<template>
  <div class="stats-page">
    <div class="stats-header">
      <h2>API Key 调用统计</h2>
      <div class="controls">
        <el-radio-group v-model="viewMode" size="small">
          <el-radio-button value="day">按天</el-radio-button>
          <el-radio-button value="month">按月</el-radio-button>
        </el-radio-group>
        <el-date-picker
          v-model="dateRange"
          type="daterange"
          value-format="YYYY-MM-DD"
          range-separator="至"
          start-placeholder="开始日期"
          end-placeholder="结束日期"
          size="small"
          @change="load"
          style="width: 240px"
        />
        <el-button :loading="loading" @click="load" size="small">刷新</el-button>
      </div>
    </div>

    <div class="stats-summary">
      <el-tag type="primary">调用：{{ derived.totalCalls }}</el-tag>
      <el-tag type="danger">失败：{{ derived.totalFails }}（{{ derivedFailRate }}）</el-tag>
      <el-tag type="success">Token：{{ formatTokens(derived.totalTokens) }}</el-tag>
      <el-tag type="warning">成本：{{ formatCost(derived.totalCost) }}</el-tag>
      <el-tag>平均延迟：{{ derived.avgLatencyMs }}ms</el-tag>
    </div>

    <div ref="chartEl" class="stats-chart"></div>

    <el-table
      :data="periodRows"
      v-loading="loading"
      stripe
      border
      empty-text="暂无数据"
    >
      <el-table-column :label="viewMode === 'day' ? '日期' : '月份'" prop="period" min-width="120" />
      <el-table-column prop="callCount" label="成功" width="90" align="right" sortable />
      <el-table-column prop="failCount" label="失败" width="90" align="right" sortable>
        <template #default="{ row }">
          <span :class="{ 'fail-nonzero': row.failCount > 0 }">{{ row.failCount }}</span>
        </template>
      </el-table-column>
      <el-table-column label="失败率" width="90" align="right" sortable :sort-by="rowFailRate">
        <template #default="{ row }">{{ rowFailRate(row) }}</template>
      </el-table-column>
      <el-table-column label="总 Token" width="110" align="right" sortable>
        <template #default="{ row }">
          <strong>{{ formatTokens(row.promptTokens + row.completionTokens) }}</strong>
        </template>
      </el-table-column>
      <el-table-column label="成本" width="110" align="right" sortable sort-by="cost">
        <template #default="{ row }">{{ formatCost(row.cost) }}</template>
      </el-table-column>
      <el-table-column label="平均延迟" width="100" align="right" sortable :sort-by="rowAvgLatency">
        <template #default="{ row }">{{ rowAvgLatency(row) }}ms</template>
      </el-table-column>
      <el-table-column label="最大延迟" width="100" align="right" sortable sort-by="latencyMaxMs">
        <template #default="{ row }">{{ row.latencyMaxMs }}ms</template>
      </el-table-column>
    </el-table>

    <h3 class="section-title">按 Key / 模型</h3>
    <el-table
      :data="entries"
      v-loading="loading"
      stripe
      border
      empty-text="暂无调用记录"
    >
      <el-table-column prop="credentialName" label="Key 名称" min-width="120" />
      <el-table-column prop="model" label="模型" min-width="160" />
      <el-table-column prop="callCount" label="成功" width="90" align="right" sortable />
      <el-table-column prop="failCount" label="失败" width="90" align="right" sortable>
        <template #default="{ row }">
          <span :class="{ 'fail-nonzero': row.failCount > 0 }">{{ row.failCount }}</span>
        </template>
      </el-table-column>
      <el-table-column label="失败率" width="90" align="right" sortable :sort-by="entryFailRate">
        <template #default="{ row }">{{ entryFailRate(row) }}</template>
      </el-table-column>
      <el-table-column label="Prompt" width="110" align="right" sortable sort-by="promptTokens">
        <template #default="{ row }">{{ formatTokens(row.promptTokens) }}</template>
      </el-table-column>
      <el-table-column label="Completion" width="120" align="right" sortable sort-by="completionTokens">
        <template #default="{ row }">{{ formatTokens(row.completionTokens) }}</template>
      </el-table-column>
      <el-table-column label="总 Token" width="110" align="right" sortable>
        <template #default="{ row }">
          <strong>{{ formatTokens(row.promptTokens + row.completionTokens) }}</strong>
        </template>
      </el-table-column>
      <el-table-column label="平均延迟" width="100" align="right" sortable :sort-by="avgLatencyOf">
        <template #default="{ row }">{{ avgLatencyOf(row) }}ms</template>
      </el-table-column>
      <el-table-column label="成本" width="110" align="right" sortable sort-by="cost">
        <template #default="{ row }">{{ formatCost(row.cost) }}</template>
      </el-table-column>
    </el-table>
  </div>
</template>

<style scoped>
.stats-page {
  max-width: 1200px;
}
.stats-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 16px;
  flex-wrap: wrap;
  gap: 12px;
}
.stats-header h2 {
  margin: 0;
}
.controls {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.stats-summary {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  margin-bottom: 16px;
}
.stats-chart {
  width: 100%;
  height: 320px;
  margin-bottom: 20px;
}
.section-title {
  margin: 24px 0 12px;
}
.fail-nonzero {
  color: #f56c6c;
  font-weight: 600;
}
</style>
