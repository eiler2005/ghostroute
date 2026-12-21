import { isClientAppMatch, isClientFacingAppFamily } from "../app-family.mjs";

export {
  appFamilyRules,
  classifyAppFamily,
  isClientFacingAppFamily,
} from "../app-family.mjs";

// A persisted consensus has already passed the name check for every member
// of the DNS set. It has no single destination to test or display.
export function isObservedClientApp(name, app) {
  return app.app_source === "dns_consensus" ? isClientFacingAppFamily(app) : isClientAppMatch(name, app);
}
