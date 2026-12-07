import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";

const cwd = fileURLToPath(new URL("../../apps/web", import.meta.url));
const artifacts = process.env.SORS_BROWSER_ARTIFACTS || resolve(homedir(), "sors-browser");
const port = process.env.SORS_BROWSER_PREVIEW_PORT || "4177";
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: ".",
  workers: 1,
  timeout: 360_000,
  expect: { timeout: 25_000 },
  reporter: "list",
  outputDir: resolve(artifacts, "test-results"),
  use: {
    baseURL,
    browserName: "chromium",
    launchOptions: { executablePath: process.env.SORS_CHROMIUM_EXECUTABLE },
    actionTimeout: 25_000,
    viewport: { width: 1360, height: 900 },
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
  webServer: {
    command: `npm run build --workspace @sors/sdk && npm run build && npm run preview -- --host 127.0.0.1 --port ${port} --strictPort`,
    cwd, url: baseURL,
  },
});
