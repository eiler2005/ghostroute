// One population of disjoint flow deltas. A shared IP can identify an app
// without contributing to either the domain count or the named app ratio.
export function flowAttribution({ sampledBytes, domainBytes, appBytes, namedAppBytes, hostBytes }) {
  const amounts = [sampledBytes, domainBytes, appBytes, namedAppBytes, hostBytes];
  if (!amounts.every(n => Number.isSafeInteger(n) && n >= 0) || !sampledBytes ||
      hostBytes > domainBytes || namedAppBytes > domainBytes || namedAppBytes > appBytes) return null;
  const unnamedBytes = sampledBytes - domainBytes;
  const appOnlyBytes = appBytes - namedAppBytes;
  if (appOnlyBytes > unnamedBytes) return null;
  return {
    sampledBytes, domainBytes, appBytes, namedAppBytes, hostBytes,
    unnamedBytes, appOnlyBytes, neitherBytes: unnamedBytes - appOnlyBytes,
    domainShare: domainBytes / sampledBytes,
    namedAppShare: domainBytes ? namedAppBytes / domainBytes : null,
    appShare: appBytes / sampledBytes,
  };
}
