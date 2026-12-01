import { test, expect } from "@playwright/test";
import fs from "node:fs/promises";
import path from "node:path";
import { execFileSync } from "node:child_process";

const frontendUrl = process.env.E2E_FRONTEND_URL || "https://sih-aeromesh-blond.vercel.app";

test("freshly uploaded light-mode mission shows awaiting-compute banner and no progress bar", async ({ page }) => {
  test.setTimeout(180_000);
  const tmpDir = path.resolve("test-results/pipeline-status");
  await fs.mkdir(tmpDir, { recursive: true });
  const videoPath = path.join(tmpDir, "tiny.mp4");
  const ffmpeg = process.env.FFMPEG_PATH || "ffmpeg";
  execFileSync(
    ffmpeg,
    [
      "-y", "-f", "lavfi", "-i", "testsrc=size=320x180:rate=10",
      "-t", "2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
      videoPath,
    ],
    { stdio: "ignore" },
  );

  await page.goto(frontendUrl, { waitUntil: "domcontentloaded" });
  await page.locator("#btn-hero-guest").click();
  await expect(page.locator(".app-shell")).toBeVisible({ timeout: 20_000 });

  await page.locator("#btn-sidebar-new-mission").click();
  await page.locator("#inc-name").fill("E2E Awaiting Compute Check");
  await page.locator("#inc-location").fill("Test Range");
  await page.locator("#inc-desc").fill("Verify light-mode awaiting compute banner.");
  await page.locator("#inc-video-file-input").setInputFiles(videoPath);
  await page.locator("#btn-launch-incident-pipeline").click();

  // Processing page should appear with awaiting-compute banner and NO progress bar
  const processingPage = page.locator(".processing-page");
  await expect(processingPage).toBeVisible({ timeout: 90_000 });
  await expect(processingPage.getByTestId("awaiting-compute-banner")).toBeVisible({ timeout: 15_000 });
  await expect(processingPage.locator('[role="progressbar"], progress')).toHaveCount(0);
  await expect(processingPage.getByText(/Needs local compute/i).first()).toBeVisible();

  // Navigate to Mission Command (Overview) and verify the same awaiting-compute state
  await page.locator(".sidebar .nav-item").filter({ hasText: /Mission Command/i }).first().click();
  const overview = page.locator(".executive-overview");
  await expect(overview).toBeVisible({ timeout: 15_000 });
  await expect(overview.getByTestId("awaiting-compute-banner")).toBeVisible({ timeout: 15_000 });
  await expect(overview.locator(".pipeline-panel [role='progressbar'], .pipeline-panel progress")).toHaveCount(0);
});
