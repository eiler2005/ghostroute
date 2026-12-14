// Operator-side only. No observations, code or regular expressions in the file.
import { appFamilyRules, isClientFacingAppFamily } from "../../../traffic-intelligence/lib/app-family.mjs";
import { pilotExactNames, pilotFamily } from "../../../traffic-intelligence/lib/pilot-catalog.mjs";

const suffixes = new Map();
for (const rule of appFamilyRules()) {
  const client = rule.source === "app_family_catalog" && isClientFacingAppFamily({ traffic_role: rule.role });
  // Keep negative entries too. They stop fallback to a broader client suffix.
  for (const host of rule.patterns) suffixes.set(host, client ? rule.family : "");
}

const families = [""];
function index(family) {
  if (!family) return 0;
  if (!families.includes(family)) families.push(family);
  return families.indexOf(family);
}

const names = new Set([...suffixes.keys(), ...pilotExactNames()]);
const rules = [...names].sort().map(host => {
  // pilotFamily resolves exact-only exceptions. A child still needs its own
  // background check on the router, including when the parent is background.
  const exactOnly = host === "maps.googleapis.com" || host.endsWith(".edgekey.net");
  return [host, index(pilotFamily(host)), index(exactOnly ? "" : suffixes.get(host))];
});
process.stdout.write(JSON.stringify({ version: 1, families, rules }) + "\n");
