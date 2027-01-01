import assert from "node:assert/strict";
import test from "node:test";
import { share } from "../src/lib/intelligence/share.mjs";

test("traffic shares distinguish unmeasured, empty, partial and complete coverage", () => {
  for (const absent of [null, undefined, NaN, Infinity, -1, 1.01]) assert.equal(share(absent), "—");
  assert.equal(share(0), "0%");
  assert.equal(share(1), "100%");
  assert.equal(share(0.4512), "45.1%");
  assert.equal(share(0.001), "0.1%");
  assert.equal(share(0.999), "99.9%");
});

test("small named or unnamed shares survive rounding in both traffic views", () => {
  assert.equal(share(46 / 100000), "0.05%");
  assert.equal(share(21 / 100000), "0.02%");
  assert.equal(share(1 / 10000), "0.01%");
  assert.equal(share(1 / 100000), "<0.01%");
  assert.equal(share(99954 / 100000), "99.95%");
  assert.equal(share(9999 / 10000), "99.99%");
  assert.equal(share(99999 / 100000), ">99.99%");
});
