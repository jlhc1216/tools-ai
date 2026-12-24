import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import {
  getStats,
  getDaily,
  getMonthly,
  getSummary,
} from "../../services/usage-stats.js";
import { sendOk } from "../../utils/envelope.js";
import type { DateRange, UsageStatsResponse } from "../../types/stats.js";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export async function statsRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    "/stats/usage",
    async (req: FastifyRequest, reply: FastifyReply) => {
      const q = req.query as Record<string, unknown>;
      const range: DateRange = {};
      if (typeof q.start === "string" && DATE_RE.test(q.start)) range.start = q.start;
      if (typeof q.end === "string" && DATE_RE.test(q.end)) range.end = q.end;
      const entries = getStats();
      const daily = getDaily(range);
      const monthly = getMonthly(range);
      const summary = getSummary();
      const data: UsageStatsResponse = {
        entries,
        daily,
        monthly,
        summary,
        updatedAt: new Date().toISOString(),
      };
      sendOk(reply, data);
    }
  );
}
