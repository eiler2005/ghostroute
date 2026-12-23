import { defineConfig, devices } from "@playwright/test";
import { resolve } from "node:path";

const standaloneDataDir = process.env.GHOSTROUTE_CONSOLE_DATA_DIR
  ? `GHOSTROUTE_CONSOLE_DATA_DIR=${JSON.stringify(resolve(process.cwd(), process.env.GHOSTROUTE_CONSOLE_DATA_DIR))} `
  : "";
const serverCommand =
  process.env.GHOSTROUTE_CONSOLE_E2E_SERVER_MODE === "start"
    ? `node scripts/prepare-e2e-server.mjs && ${standaloneDataDir}HOSTNAME=127.0.0.1 PORT=3217 node .next/standalone/server.js`
    : "npm run dev -- --hostname 127.0.0.1 --port 3217";

export default defineConfig({
  testDir: "./tests/e2e",
  timeout: 30_000,
  use: {
    baseURL: "http://127.0.0.1:3217",
    trace: "retain-on-failure",
  },
  webServer: [
    {
      command: serverCommand,
      url: "http://127.0.0.1:3217/api/health",
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      // Exercise the same streamed HTML promotion as the public read-only path.
      command: "python3 -B ../vps/buffer-proxy.py",
      env: {
        GHOSTROUTE_BUFFER_LISTEN_HOST: "127.0.0.1",
        GHOSTROUTE_BUFFER_LISTEN_PORT: "3218",
        GHOSTROUTE_BUFFER_UPSTREAM_HOST: "127.0.0.1",
        GHOSTROUTE_BUFFER_UPSTREAM_PORT: "3217",
        GHOSTROUTE_BUFFER_DISABLE_NEXT_JS: "1",
      },
      url: "http://127.0.0.1:3218/api/health",
      reuseExistingServer: false,
      timeout: 60_000,
    },
  ],
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } },
    { name: "mobile", use: { ...devices["Pixel 7"] } },
    { name: "iphone", use: { ...devices["iPhone 15"], browserName: "webkit" } },
  ],
});
