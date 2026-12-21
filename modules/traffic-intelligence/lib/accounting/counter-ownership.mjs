function publicationChains(intervals) {
  const chains = [];
  let boundaries = [];
  const finish = () => {
    if (boundaries.length > 2) {
      chains.push({ start: boundaries[0], end: boundaries.at(-1), boundaries, publication: intervals[0].publication });
    }
    boundaries = [];
  };
  let previous;
  for (const interval of intervals) {
    if (previous?.start === interval.start && previous.end === interval.end) continue;
    if (previous?.end !== interval.start) {
      finish();
      boundaries.push(interval.start);
    }
    boundaries.push(interval.end);
    previous = interval;
  }
  finish();
  return chains;
}

function chainIndex(chains, from, to) {
  if (from + 1 === to) {
    const chain = chains[from];
    return { start: chain.start, end: chain.end, publication: chain.publication, chain };
  }
  const midpoint = Math.floor((from + to) / 2);
  const left = chainIndex(chains, from, midpoint);
  const right = chainIndex(chains, midpoint, to);
  return {
    start: left.start, end: Math.max(left.end, right.end), publication: Math.max(left.publication, right.publication),
    left, right,
  };
}

function hasCoveringChain(node, interval) {
  if (node.start > interval.start || node.end < interval.end || node.publication <= interval.publication) return false;
  if (!node.chain) return hasCoveringChain(node.right, interval) || hasCoveringChain(node.left, interval);

  // The old interval must cross an internal boundary. The original ledger
  // still decides which row owns containment and exact duplicates.
  const { boundaries } = node.chain;
  let low = 1, high = boundaries.length - 1;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (boundaries[middle] <= interval.start) low = middle + 1;
    else high = middle;
  }
  return boundaries[low] < interval.end;
}

function evidenceByStart(intervals) {
  // Summarize the newest-first publication history for each start.
  // Keep the two furthest ends from distinct publications for the second half.
  const index = new Map();
  for (let i = intervals.length - 1; i >= 0; i--) {
    const interval = intervals[i];
    if (!index.has(interval.start)) index.set(interval.start, []);
    const history = index.get(interval.start);
    const previous = history.at(-1);
    const shortest = !previous || interval.end < previous.shortest.end ? interval : previous.shortest;
    let longest = previous?.longest;
    let alternate = previous?.alternate;
    if (!longest || interval.end > longest.end) {
      if (longest?.publication !== interval.publication) alternate = longest;
      longest = interval;
    } else if (longest.publication !== interval.publication && (!alternate || interval.end > alternate.end)) {
      alternate = interval;
    }
    history.push({ publication: interval.publication, shortest, longest, alternate });
  }
  return index;
}

function newerEvidence(index, start, publication) {
  const history = index.get(start);
  if (!history) return undefined;
  let low = 0, high = history.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (history[middle].publication > publication) low = middle + 1;
    else high = middle;
  }
  return history[low - 1];
}

function hasExactPair(index, interval) {
  const first = newerEvidence(index, interval.start, interval.publication)?.shortest;
  if (!first || first.end >= interval.end) return false;
  const continuation = newerEvidence(index, first.end, interval.publication);
  const second = continuation?.longest.publication === first.publication
    ? continuation.alternate : continuation?.longest;
  return second?.end >= interval.end;
}

// Input is one homogeneous counter series. A replay may publish only one
// half of a replacement again. Keep the cross-publication check to a pair
// starting exactly at the old boundary, with the shortest newer first half.
export function supersededCounters(list) {
  const intervals = [];
  for (const row of list) {
    const start = Date.parse(row.raw?.interval_start_utc);
    const end = Date.parse(row.raw?.interval_end_utc);
    const time = Date.parse(row.publication_time);
    if (start < end && Number.isFinite(time) && row.snapshot_id != null) {
      intervals.push({ row, start, end, time });
    }
  }
  intervals.sort((a, b) => a.time - b.time || a.row.snapshot_id - b.row.snapshot_id
    || a.start - b.start || b.end - a.end || b.row.rowid - a.row.rowid);
  const chains = [];
  const superseded = new Set();
  let from = 0;
  while (from < intervals.length) {
    const first = intervals[from];
    let to = from;
    while (to < intervals.length && intervals[to].time === first.time
        && intervals[to].row.snapshot_id === first.row.snapshot_id) {
      intervals[to].publication = from;
      to++;
    }
    for (const chain of publicationChains(intervals.slice(from, to))) chains.push(chain);
    from = to;
  }
  chains.sort((a, b) => a.start - b.start || b.publication - a.publication);
  const index = chains.length ? chainIndex(chains, 0, chains.length) : null;
  const exact = evidenceByStart(intervals);
  for (const interval of intervals) {
    if ((index && hasCoveringChain(index, interval)) || hasExactPair(exact, interval)) superseded.add(interval.row);
  }
  return superseded;
}
