import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { launchBrowser, openFixture, snapshot } from './composer-production.fixture.mjs';

const { loadThemeRegistry } = createRequire(import.meta.url)('../../theme-registry.cjs');
const registry = loadThemeRegistry(fileURLToPath(new URL('../../assets/web-app/', import.meta.url)));
const statuses = {
  new: 'rgb(133, 139, 148)',
  in_progress: 'rgb(66, 133, 244)',
  testing: 'rgb(212, 162, 13)',
  awaiting_implementation: 'rgb(232, 120, 35)',
  done: 'rgb(46, 164, 79)',
};

function luminance([red, green, blue]) {
  const linear = [red, green, blue].map(channel => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

async function checkSkyBadges(badges, width) {
  const samples = await badges.evaluateAll(nodes => {
    const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    function rgba(cssColor) {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = cssColor;
      ctx.fillRect(0, 0, 1, 1);
      return [...ctx.getImageData(0, 0, 1, 1).data];
    }
    return Object.fromEntries(nodes.map(node => {
      const style = getComputedStyle(node);
      return [node.dataset.workflowStatus, {
        ink: rgba(style.color), fill: rgba(style.backgroundColor), rim: rgba(style.borderTopColor),
      }];
    }));
  });
  assert.deepEqual(Object.keys(samples).sort(), Object.keys(statuses).sort());
  for (const [status, { ink, fill, rim }] of Object.entries(samples)) {
    const label = 'Nexus Sky / ' + status + ' at ' + width;
    const expected = statuses[status].match(/\d+/gu).map(Number);
    // The translucent rim carries the canonical status hue. Canvas round-trips
    // through premultiplied alpha, which can shift an RGB channel by one.
    assert.ok(rim[3] > 0 && expected.every((value, i) => Math.abs(rim[i] - value) <= 1), label + ' rim: ' + rim);
    assert.equal(ink[3], 255, label + ' text opacity');
    assert.equal(fill[3], 255, label + ' badge opacity');
    const low = Math.min(luminance(ink), luminance(fill));
    const high = Math.max(luminance(ink), luminance(fill));
    const contrast = (high + 0.05) / (low + 0.05);
    assert.ok(contrast >= 4.5, label + ' contrast: ' + contrast);
  }
}

test('Task status badges and provider dots retain their colors across every theme', { timeout: 60_000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
    const data = snapshot();
    data.tasks[1].provider = 'claude';
    data.boardTasks = Object.keys(statuses).map((status, index) => ({
      id: 'color-' + status, taskNumber: 'HUB-' + (index + 1), title: status,
      description: '', status: 'open', workflowStatus: status, revision: 1,
      bucket: 'workspace', workspaceId: 'workspace-1', attachments: [], checklist: [],
    }));
    const missing = [];
    page.on('response', response => { if (response.status() >= 400) missing.push(response.url()); });
    const diagnostics = await openFixture(page, { fixtureSnapshot: data });
    await page.route('**/themes/**', async route => {
      const resource = registry.resources.get(new URL(route.request().url()).pathname);
      // CSS custom-property URLs may resolve at their shared styles.css use site.
      // Keep this fixture's texture requests within the owning theme package.
      if (resource?.contentType === 'text/css; charset=utf-8') {
        const css = await readFile(resource.file, 'utf8');
        return route.fulfill({ contentType: resource.contentType, body: css.replace(
          /url\((["']?)(\.\.?\/[^"')]+)\1\)/gu,
          (_, quote, relative) => 'url("' + new URL(relative, route.request().url()).href + '")') });
      }
      return resource ? route.fulfill({ contentType: resource.contentType, path: resource.file })
        : route.abort();
    });
    for (const theme of registry.themes) {
      for (const stylesheet of theme.styles) {
        const ruleCount = await page.evaluate(url => new Promise((resolve, reject) => {
          const link = document.createElement('link');
          link.rel = 'stylesheet';
          link.href = url;
          link.onload = () => resolve(link.sheet.cssRules.length);
          link.onerror = () => reject(new Error('Stylesheet failed: ' + url));
          document.head.append(link);
        }), '/themes/' + theme.id + '/' + stylesheet);
        assert.ok(ruleCount > 0, theme.id + ' stylesheet loaded');
      }
    }
    await page.addStyleTag({ content: '* { transition: none !important; }' });
    await page.locator('[data-view-button="dashboard"]').click();
    await page.locator('[data-task-board-view="list"]').click();
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 1000 });
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      for (const theme of registry.themes) {
        await page.evaluate(({ id, assets }) => {
          document.documentElement.dataset.theme = id;
          for (const asset of assets) document.documentElement.style.setProperty(
            '--' + id + '-' + asset.id + '-asset', 'url("/themes/' + id + '/' + asset.file + '")');
        }, theme);
        const badges = page.locator('[data-task-board] .board-task-status');
        if (theme.id === 'nexus-sky') {
          await checkSkyBadges(badges, width);
        } else {
          const colors = await badges.evaluateAll(nodes =>
            Object.fromEntries(nodes.map(node => [node.dataset.workflowStatus, getComputedStyle(node).color])));
          assert.deepEqual(colors, statuses, theme.id + ' at ' + width);
        }
        for (const [provider, color] of [['codex', 'rgb(108, 178, 255)'], ['claude', 'rgb(224, 138, 99)']]) {
          const dots = page.locator('.stream-tab .provider-dot[data-provider="' + provider + '"]');
          assert.ok(await dots.count(), provider + ' dot is rendered');
          for (const actual of await dots.evaluateAll(nodes => nodes.map(node => getComputedStyle(node).backgroundColor))) {
            assert.equal(actual, color, theme.id + ' / ' + provider + ' at ' + width);
          }
        }
      }
    }
    assert.deepEqual(diagnostics, [], missing.join('\n'));
  } finally {
    await browser.close();
  }
});
