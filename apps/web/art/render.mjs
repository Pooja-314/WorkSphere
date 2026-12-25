/**
 * Renders the page objects to public/art: node art/render.mjs [name...]
 * Needs a Chromium with WebGL (the one Playwright uses) and esbuild, which Vitest installs.
 */
/* global window -- the callbacks given to page.evaluate run in the browser */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { build } from 'esbuild';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, '../public/art');
mkdirSync(out, { recursive: true });
const bundle = await build({
  entryPoints: [join(here, 'objects.ts')],
  bundle: true,
  write: false,
  format: 'iife',
});
const browser = await chromium.launch({
  channel: process.env.PLAYWRIGHT_CHANNEL,
  executablePath: process.env.CHROMIUM_PATH,
  args: ['--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
const page = await browser.newPage();
await page.addScriptTag({ content: bundle.outputFiles[0].text });
const names = process.argv.slice(2);
if (!names.length || names.includes('board')) {
  const url = await page.evaluate(() => window.renderBoard(1200, 420));
  writeFileSync(join(out, 'board.webp'), Buffer.from(url.split(',')[1], 'base64'));
}
for (const name of names.length
  ? names.filter((name) => name !== 'board')
  : await page.evaluate(() => window.NAMES)) {
  for (const theme of ['light', 'dark']) {
    const url = await page.evaluate(
      ([n, t]) => window.renderObject(n, t, 440, 330, 64),
      [name, theme],
    );
    const file = Buffer.from(url.split(',')[1], 'base64');
    writeFileSync(join(out, `${name}-${theme}.webp`), file);
    process.stdout.write(`${name} ${theme} ${(file.length / 1024).toFixed(1)} KB\n`);
  }
}
await browser.close();
