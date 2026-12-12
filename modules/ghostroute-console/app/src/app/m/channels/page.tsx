import { ChannelOverview } from "@/components/ChannelOverview";
import { MobileShell } from "@/components/MobileShell";
import { filtersFromSearchParams, type SearchParams } from "@/lib/server/page";
import { buildLightweightShellModel } from "@/lib/server/selectors/shell";
import { channelOverview } from "@/lib/server/selectors/channels";

export default async function MobileChannelsPage({ searchParams }: { searchParams?: SearchParams }) {
  const params = searchParams ? await searchParams : {};
  const filters = await filtersFromSearchParams(Promise.resolve(params));
  return <MobileShell active="/m/channels" model={buildLightweightShellModel(filters)} filters={filters} desktopPath="/channels">
    <ChannelOverview {...channelOverview(filters, params)} />
  </MobileShell>;
}
