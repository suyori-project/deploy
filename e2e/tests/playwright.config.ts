import { defineConfig } from "@playwright/test";

const browser = process.env.E2E_BROWSER || "chromium";
if (browser !== "chromium" && browser !== "firefox")
  throw new Error("Unsupported browser");

export default defineConfig({
  testDir: ".",
  timeout: 90_000,
  expect: { timeout: 20_000 },
  workers: 1,
  retries: 0,
  reporter: [["./reporter.ts"]],
  projects: [
    {
      name: browser,
      use: {
        browserName: browser,
        headless: true,
        actionTimeout: 15_000,
        video: "off",
        trace: "off",
        // The isolated Compose test network serves HTTP on these two app origins.
        ...(browser === "chromium"
          ? {
              channel: "chromium",
              launchOptions: {
                args: [
                  "--unsafely-treat-insecure-origin-as-secure=http://client-web:8080,http://client-peer:8080",
                  "--autoplay-policy=no-user-gesture-required",
                ],
              },
            }
          : {
              launchOptions: {
                firefoxUserPrefs: {
                  "dom.securecontext.allowlist": "client-web,client-peer",
                  "security.mixed_content.upgrade_display_content": false,
                  "media.autoplay.default": 0,
                },
              },
            }),
      },
    },
  ],
});
