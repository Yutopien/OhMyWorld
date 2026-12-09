import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, defineConfig } from '@playwright/test';

if (!process.env.DSH_RELEASE_CONTEXT) {
  throw new Error('请运行 pnpm run test:release，在目标 DSH 中安装实际发布包后执行浏览器验收。');
}
const context: { resultDir: string } = JSON.parse(process.env.DSH_RELEASE_CONTEXT);
const windowsProgramFiles = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles];
const edge = process.platform === 'win32' ? windowsProgramFiles.flatMap(directory => directory ?
  [join(directory, 'Microsoft', 'Edge', 'Application', 'msedge.exe')] : []) : [];
const executablePath = process.env.DSH_RELEASE_BROWSER ?? [chromium.executablePath(), ...edge].find(existsSync);
if (!executablePath || !existsSync(executablePath)) {
  throw new Error('找不到可运行的 Playwright Chromium 或 Microsoft Edge。请安装 Playwright Chromium 或设置 DSH_RELEASE_BROWSER。');
}

export default defineConfig({
  testDir: './tests/e2e',
  testMatch: 'dsh-room.spec.ts',
  outputDir: context.resultDir,
  forbidOnly: true,
  workers: 1,
  retries: 0,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  reporter: [['line'], ['json']],
  use: {
    browserName: 'chromium',
    headless: true,
    locale: 'zh-CN',
    viewport: { width: 1440, height: 1000 },
    actionTimeout: 20_000,
    navigationTimeout: 25_000,
    launchOptions: { executablePath },
    trace: 'retain-on-failure',
  },
});
