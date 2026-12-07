const { homedir } = require("node:os");
const { resolve } = require("node:path");
const desktop = require("lighthouse/core/config/desktop-config.js").default.settings;
const mode = process.env.SORS_LIGHTHOUSE_MODE === "desktop" ? "desktop" : "mobile";

module.exports = {
  ci: {
    collect: {
      url: ["http://127.0.0.1:4175/"],
      startServerCommand: "npm run preview -- --host 127.0.0.1 --port 4175 --strictPort",
      startServerReadyPattern: "Local:",
      numberOfRuns: 5,
      chromePath: process.env.SORS_CHROMIUM_EXECUTABLE,
      settings: {
        ...(mode === "desktop" ? desktop : {}),
        onlyCategories: ["performance", "accessibility", "best-practices"],
        chromeFlags: ["--headless", "--no-sandbox"],
      },
    },
    assert: {
      assertions: {
        "categories:performance": ["error", { minScore: 0.90, aggregationMethod: "median" }],
        "categories:accessibility": ["error", { minScore: 0.95, aggregationMethod: "median" }],
        "categories:best-practices": ["error", { minScore: 0.95, aggregationMethod: "median" }],
        "largest-contentful-paint": ["error", { maxNumericValue: 2500, aggregationMethod: "median" }],
        "cumulative-layout-shift": ["error", { maxNumericValue: 0.1, aggregationMethod: "median" }],
        "errors-in-console": "error",
      },
    },
    upload: {
      target: "filesystem",
      outputDir: resolve(process.env.SORS_BROWSER_ARTIFACTS || resolve(homedir(), "sors-browser"), "lighthouse", mode),
    },
  },
};
