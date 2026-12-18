import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: ".",
  timeout: 90_000,
  expect: { timeout: 20_000 },
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  use: {
    browserName: "chromium",
    channel: "chromium",
    headless: true,
    ignoreHTTPSErrors: true,
    video: "off",
    trace: "retain-on-failure",
    launchOptions: {
      args: [
        "--unsafely-treat-insecure-origin-as-secure=http://client-web:8080",
        "--autoplay-policy=no-user-gesture-required",
      ],
    },
  },
});
