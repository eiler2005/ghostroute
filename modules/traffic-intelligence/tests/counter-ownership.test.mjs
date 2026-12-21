import assert from "node:assert/strict";
import test from "node:test";
import { supersededCounters } from "../lib/accounting/counter-ownership.mjs";

const at = (minute) => new Date(Date.UTC(2026, 11, 20, 11) + minute * 60_000).toISOString();
let rowid = 0;
const counter = (start, end, collected, snapshot, bytes = 50) => Object.freeze({
  rowid: ++rowid, snapshot_id: snapshot, publication_time: at(collected), bytes,
  raw: Object.freeze({ interval_start_utc: at(start), interval_end_utc: at(end) }),
});

test("a later publication replaces the old straddling counter with both adjacent counters", () => {
  const old = counter(30, 36, 36, 1, 60);
  const first = counter(30, 35, 40, 2);
  const second = counter(35, 40, 40, 2);
  const rows = Object.freeze([second, old, first]);
  const superseded = supersededCounters(rows);
  assert.equal(superseded.size, 1);
  assert.ok(superseded.has(old));
  assert.equal(rows.filter(row => !superseded.has(row)).reduce((sum, row) => sum + row.bytes, 0), 100);
});

test("only a genuine boundary crossed within a newly published chain proves replacement", () => {
  const spanning = counter(31, 44, 44, 1);
  const withinOne = counter(31, 34, 44, 1);
  const equalsOne = counter(35, 40, 44, 1);
  const endsAtCut = counter(30, 35, 44, 1);
  const beginsAtCut = counter(35, 39, 44, 1);
  const extendsBeyond = counter(31, 46, 46, 1);
  const replacements = [counter(30, 35, 47, 2), counter(35, 40, 47, 2), counter(40, 45, 47, 2)];
  assert.deepEqual(supersededCounters([spanning, withinOne, equalsOne, endsAtCut, beginsAtCut, extendsBeyond, ...replacements]), new Set([spanning]));
  assert.deepEqual(supersededCounters([spanning, counter(30, 45, 47, 2)]), new Set());
});

test("a replay of the second half preserves an exact adjacent replacement", () => {
  const old = counter(30, 36, 36, 1, 60);
  const first = counter(30, 35, 40, 2);
  const second = counter(35, 40, 40, 3, 60);
  assert.deepEqual(supersededCounters([second, old, first]), new Set([old]));
});

test("gaps, overlaps, broader coverage and older halves cannot prove a replacement", () => {
  const old = counter(30, 38, 38, 1);
  for (const [first, second] of [
    [counter(30, 33, 40, 2), counter(35, 40, 40, 2)],
    [counter(30, 36, 40, 2), counter(35, 40, 40, 2)],
    [counter(30, 33, 40, 2), counter(35, 40, 40, 3)],
    [counter(30, 36, 40, 2), counter(35, 40, 40, 3)],
    [counter(29, 35, 40, 2), counter(35, 40, 40, 3)],
    [counter(30, 35, 37, 2), counter(35, 40, 40, 3)],
    [counter(30, 35, 40, 2), counter(35, 40, 38, 1)],
    [counter(30, 38, 40, 2), counter(38, 40, 40, 3)],
    [counter(30, 35, 37, 2), counter(35, 40, 37, 2)],
    [counter(30, 35, 38, 1), counter(35, 40, 38, 1)],
  ]) {
    assert.deepEqual(supersededCounters([old, first, second]), new Set());
  }
});

test("an ambiguous shorter first half without an adjacent continuation keeps the old counter", () => {
  const old = counter(30, 38, 38, 1);
  const shortest = counter(30, 34, 39, 2);
  const wider = counter(30, 35, 40, 3);
  const second = counter(35, 40, 40, 4);
  assert.deepEqual(supersededCounters([old, shortest, wider, second]), new Set());
});

test("duplicate rows and repeated chains keep a single replacement decision", () => {
  const old = counter(30, 36, 36, 1);
  const first = counter(30, 35, 36, 2);
  const duplicate = counter(30, 35, 36, 2);
  const second = counter(35, 40, 36, 2);
  const repeatedChain = [counter(30, 35, 42, 3), counter(35, 40, 42, 3)];
  assert.deepEqual(supersededCounters([old, first, duplicate, second, ...repeatedChain]), new Set([old]));
});

test("disjoint series history remains searchable across many publications", () => {
  const rows = [], originals = [];
  for (let index = 0; index < 2048; index++) {
    const start = index * 10, snapshot = index * 3;
    const old = counter(start, start + 6, start + 6, snapshot);
    originals.push(old);
    rows.push(old, counter(start, start + 5, start + 10, snapshot + 1), counter(start + 5, start + 10, start + 10, snapshot + 2));
  }
  assert.deepEqual(supersededCounters(rows.reverse()), new Set(originals));
});
