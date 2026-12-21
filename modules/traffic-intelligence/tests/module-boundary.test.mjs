import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, realpathSync } from "node:fs";
import { isBuiltin } from "node:module";
import { join, resolve, dirname, sep } from "node:path";

test("accounting works with the Traffic Intelligence library and Node alone", async () => {
  const lib = realpathSync(join(import.meta.dirname, "../lib"));
  const accounting = join(lib, "accounting");
  for (const name of readdirSync(accounting, { recursive: true })) {
    if (!name.endsWith(".mjs")) continue;
    const file = join(accounting, name);
    const source = readFileSync(file, "utf8");
    for (const [, ref] of source.matchAll(/(?:\bfrom\s*|\b(?:import|require)\s*\(?\s*)["']([^"']+)["']/g)) {
      if (isBuiltin(ref)) continue;
      assert.ok(ref.startsWith(".") && realpathSync(resolve(dirname(file), ref)).startsWith(lib + sep),
        `${name} depends on ${ref} outside Traffic Intelligence`);
    }
    await import(file);
  }
});
