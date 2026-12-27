// Match only the original Console sources in the standalone server's source maps.
// Next also ships dependencies and virtual React proxies with similar names.
const { readFileSync, readdirSync, existsSync } = require("node:fs");
const { fileURLToPath } = require("node:url");
const { resolve } = require("node:path");
const convert = require("v8-to-istanbul");

async function main(dir) {
  const hits = {};
  for (const file of readdirSync(dir).filter(name => /^coverage-.*\.json$/.test(name))) {
    const data = JSON.parse(readFileSync(resolve(dir, file)));
    for (const script of data.result) {
      if (!script.url.includes("/.next/server/") || !script.url.startsWith("file:")) continue;
      const map = data["source-map-cache"]?.[script.url]?.data;
      if (!map?.sourcesContent) continue;
      const sources = new Set();
      for (const [i, source] of map.sources.entries()) {
        const name = source.replace(/^webpack:\/\/ghostroute-console\//, "");
        if (!/^src\/[\w/.[\]()-]+\.(mjs|ts|tsx)$/.test(name) || !existsSync(name)) continue;
        if (readFileSync(name, "utf8").trim() === map.sourcesContent[i]?.trim()) sources.add(name);
      }
      if (!sources.size) continue;
      const collector = convert(fileURLToPath(script.url), 0, { sourceMap: { sourcemap: map } });
      await collector.load();
      collector.applyCoverage(script.functions);
      for (const [filename, result] of Object.entries(collector.toIstanbul())) {
        const name = filename.split("/ghostroute-console/").pop();
        if (!sources.has(name)) continue;
        const lines = hits[name] ||= new Set();
        for (const [idx, count] of Object.entries(result.s)) {
          if (count > 0) lines.add(result.statementMap[idx].start.line);
        }
      }
    }
  }
  if (!hits["src/app/page.tsx"]?.size || !hits["src/app/m/page.tsx"]?.size)
    throw Error("Both home pages require mapped server coverage");
  for (const [file, lines] of Object.entries(hits)) {
    console.log("SF:" + file);
    for (const line of lines) console.log("DA:" + line + ",1");
    console.log("end_of_record");
  }
}

main(process.argv[2]).catch(error => { console.error(error); process.exitCode = 1; });
