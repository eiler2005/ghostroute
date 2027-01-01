import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

function fingerprint(...paths) {
  const hash = createHash("sha256");
  for (const path of paths) hash.update(readFileSync(new URL(path, import.meta.url)));
  return hash.digest("hex").slice(0, 12);
}

const revision = value => typeof value === "string" && /^[a-f0-9]{7,40}$/.test(value) ? value : "unknown";

// These files are bind mounted independently of the image that supplies Node.
export function releaseVersions(collector, release = process.env.TRAFFIC_ANALYZER_REVISION) {
  return {
    release: revision(release), collector: revision(collector),
    nameEvidence: fingerprint("../traffic-name-evidence.mjs"),
    applicationCatalog: fingerprint("../app-family.mjs"),
    classifier: fingerprint("../classification.mjs"),
    qualityPolicy: fingerprint("../traffic-quality.mjs", "../traffic-coverage.mjs", "../traffic-transfers.mjs", "./criteria.mjs", "./regression.mjs"),
  };
}
