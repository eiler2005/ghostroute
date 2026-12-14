import { classifyAppFamily, isClientAppMatch } from "./app-family.mjs";

// Exact names only. See attribution-catalog.md for the pinned V2Fly sources.
const additional = new Map([
  ["youtubekids.com", "YouTube"],
  ["www.youtubekids.com", "YouTube"],
  ["disneyplus.com", "Disney+"],
  ["www.disneyplus.com", "Disney+"],
  ["soundcloud.com", "SoundCloud"],
  ["www.soundcloud.com", "SoundCloud"],
  ["playstation.com", "PlayStation"],
  ["www.playstation.com", "PlayStation"],
  ["store.playstation.com", "PlayStation"],
  ["xbox.com", "Xbox"],
  ["www.xbox.com", "Xbox"],
  ["gamepass.com", "Xbox"],
  ["leagueoflegends.com", "Riot Games"],
  ["www.leagueoflegends.com", "Riot Games"],
  ["playvalorant.com", "Riot Games"],
  ["www.playvalorant.com", "Riot Games"],
]);

export function pilotExactNames() {
  return [...additional.keys()];
}

export function pilotFamily(name) {
  if (typeof name !== "string") return null;
  const app = classifyAppFamily(name);
  if (isClientAppMatch(name, app)) return app.app_family;
  if (app.app_source !== "none") return null;

  const family = additional.get(name.toLowerCase().replace(/\.$/, ""));
  if (!family) return null;
  const candidate = { app_family: family, traffic_role: "client", app_source: "app_family_catalog" };
  return isClientAppMatch(name, candidate) ? family : null;
}
