import { headers } from "next/headers";
import { dataDir } from "../paths";
import { loadClientTrafficIntelligence, loadReleaseQuality, loadTrafficTypes } from "../traffic-types.mjs";

export type ReleaseQualityModel = NonNullable<ReturnType<typeof loadReleaseQuality>>;

export async function getReleaseQualityModel(): Promise<{ report: ReleaseQualityModel | null; ru: boolean }> {
  const ru = /^ru\b/i.test((await headers()).get("accept-language") || "");
  return { report: loadReleaseQuality(dataDir()), ru };
}

export function getTrafficIntelligenceModel() {
  return loadTrafficTypes(dataDir());
}

export type TrafficIntelligenceModel = ReturnType<typeof getTrafficIntelligenceModel>;

export function getClientTrafficIntelligenceModel(client: Record<string, any>) {
  const clientKey = client.client_key;
  return clientKey ? loadClientTrafficIntelligence(dataDir(), { clientKey: String(clientKey) }) : null;
}

export type ClientTrafficIntelligenceModel = NonNullable<ReturnType<typeof getClientTrafficIntelligenceModel>>;
