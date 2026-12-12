import { NextResponse } from "next/server";
import { buildBudgetModel } from "@/lib/server/selectors/budget";
import { filtersFromSearchParams } from "@/lib/server/page";

export const dynamic = "force-dynamic";
export const revalidate = 300;

function quotaBytes(bytesEnv: string, gbEnv: string) {
  const rawBytes = Number(process.env[bytesEnv] || 0);
  if (Number.isFinite(rawBytes) && rawBytes > 0) return rawBytes;
  const gb = Number(process.env[gbEnv] || 0);
  return Number.isFinite(gb) && gb > 0 ? gb * 1024 ** 3 : 0;
}

export async function GET(request: Request) {
  const filters = await filtersFromSearchParams(Promise.resolve(Object.fromEntries(new URL(request.url).searchParams)));
  const model = buildBudgetModel(filters);
  return NextResponse.json({
    generated_at: model.generatedAt,
    freshness_minutes: model.freshnessMinutes,
    quotas: {
      vps_bytes: quotaBytes("GHOSTROUTE_CONSOLE_VPS_QUOTA_BYTES", "GHOSTROUTE_CONSOLE_VPS_QUOTA_GB"),
      lte_bytes: quotaBytes("GHOSTROUTE_CONSOLE_LTE_QUOTA_BYTES", "GHOSTROUTE_CONSOLE_LTE_QUOTA_GB"),
    },
    usage: {
      vps_bytes: model.totals.viaVpsBytes,
      direct_bytes: model.totals.directBytes,
      observed_bytes: model.totals.observedBytes,
    },
    history: {
      hourly: model.hourlyTraffic,
      daily: model.budget.daily,
      reset_day: model.budget.resetDay,
      cycle: model.budget.cycle,
      forecast_vps_bytes: model.budget.forecast,
      provider_billing_enabled: process.env.GHOSTROUTE_PROVIDER_BILLING_ENABLED === "1",
    },
    clients: model.devices.slice(0, 50).map((device: Record<string, any>) => {
      const { raw, ...row } = device;
      return row;
    }),
  });
}
