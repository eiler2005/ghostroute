import { dataDir } from "../paths";
import { loadClientTrafficIntelligence, loadTrafficTypes } from "../traffic-types.mjs";

export function getTrafficIntelligenceModel() {
  return loadTrafficTypes(dataDir());
}

export type TrafficIntelligenceModel = ReturnType<typeof getTrafficIntelligenceModel>;

export function getClientTrafficIntelligenceModel(client: Record<string, any>) {
  const clientKey = client.client_key;
  return clientKey ? loadClientTrafficIntelligence(dataDir(), { clientKey: String(clientKey) }) : null;
}

export type ClientTrafficIntelligenceModel = NonNullable<ReturnType<typeof getClientTrafficIntelligenceModel>>;
