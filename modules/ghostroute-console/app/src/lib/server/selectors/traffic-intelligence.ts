import { dataDir } from "../paths";
import { loadTrafficTypes } from "../traffic-types.mjs";

export function getTrafficIntelligenceModel() {
  return loadTrafficTypes(dataDir());
}

export type TrafficIntelligenceModel = ReturnType<typeof getTrafficIntelligenceModel>;
