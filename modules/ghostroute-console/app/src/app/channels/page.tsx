import { ChannelOverview } from "@/components/ChannelOverview";
import { ConsoleShell } from "@/components/ConsoleShell";
import { filtersFromSearchParams, type SearchParams } from "@/lib/server/page";
import { buildHealthModel } from "@/lib/server/selectors/health";
import { channelOverview } from "@/lib/server/selectors/channels";

export default async function ChannelsPage({ searchParams }: { searchParams?: SearchParams }) {
  const params = searchParams ? await searchParams : {};
  const filters = await filtersFromSearchParams(Promise.resolve(params));
  return <ConsoleShell active="/channels" model={buildHealthModel(filters)} filters={filters}>
    <ChannelOverview desktop={params.desktop === "1"} {...channelOverview(filters, params)} />
  </ConsoleShell>;
}
