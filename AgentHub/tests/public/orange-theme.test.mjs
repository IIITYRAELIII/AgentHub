import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";

const require = createRequire(import.meta.url);
const { loadThemeRegistry } = require("../../theme-registry.cjs");

function normalizeHex(value) {
  const trimmed = String(value ?? "").trim().toLowerCase();
  if (/^#[0-9a-f]{3}$/u.test(trimmed)) {
    return `#${trimmed[1]}${trimmed[1]}${trimmed[2]}${trimmed[2]}${trimmed[3]}${trimmed[3]}`;
  }
  if (/^#[0-9a-f]{6}$/u.test(trimmed)) return trimmed;
  throw new Error(`Ожидался hex-цвет, получено: ${value}`);
}

function relativeLuminance(hexColor) {
  const hex = normalizeHex(hexColor).slice(1);
  const [r, g, b] = [0, 2, 4].map((offset) => {
    const channel = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(foreground, background) {
  const foregroundLuminance = relativeLuminance(foreground);
  const backgroundLuminance = relativeLuminance(background);
  const lighter = Math.max(foregroundLuminance, backgroundLuminance);
  const darker = Math.min(foregroundLuminance, backgroundLuminance);
  return (lighter + 0.05) / (darker + 0.05);
}

function parseCssVariables(css, selector) {
  const normalizedCss = css.replace(/\r\n?/gu, "\n");
  const escapedSelector = selector.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const match = normalizedCss.match(new RegExp(`${escapedSelector}\\s*\\{(?<body>[\\s\\S]*?)\\n\\}`, "u"));
  assert.ok(match?.groups?.body, `CSS-блок не найден: ${selector}`);
  return Object.fromEntries(
    [...match.groups.body.matchAll(/--([a-z0-9-]+)\s*:\s*([^;]+);/giu)].map(([, name, value]) => [
      `--${name}`,
      value.trim(),
    ]),
  );
}

function assertContrast({ foreground, background, minimum = 4.5, label }) {
  const ratio = contrastRatio(foreground, background);
  assert.ok(
    ratio >= minimum,
    `${label}: ${normalizeHex(foreground)} on ${normalizeHex(background)} = ${ratio.toFixed(2)}:1, expected >= ${minimum}:1`,
  );
}

test("orange theme is discovered without a theme-owned focus controller", () => {
  const registry = loadThemeRegistry(fileURLToPath(new URL("../../assets/web-app", import.meta.url)));
  const theme = registry.themes.find((item) => item.id === "orange");
  assert.equal(theme?.name, "Апельсин");
  assert.deepEqual(theme?.scripts, []);
  assert.equal(registry.resources.has("/themes/orange/theme.css"), true);
  assert.equal(registry.resources.has("/themes/orange/focus-mode.js"), false);
});

test("orange theme text roles meet the AA contrast contract", async () => {
  // The theme is shipped as CSS custom properties consumed by multiple shells.
  // There is no browser CSSOM in the current unit harness, so this test treats
  // the published theme variables as the executable accessibility contract.
  const css = await readFile(new URL("../../assets/web-app/themes/orange/theme.css", import.meta.url), "utf8");
  const root = parseCssVariables(css, 'html[data-theme="orange"]');
  const dark = {
    ...root,
    ...parseCssVariables(css, 'html[data-theme="orange"] .task-rail'),
  };

  const rootTextRoles = [
    "--text",
    "--text-soft",
    "--text-muted",
    "--text-faint",
    "--accent",
    "--warning",
    "--ok",
    "--pending",
  ];
  const rootBackgrounds = [
    ["--bg", root["--bg"]],
    ["--surface-1", root["--surface-1"]],
    ["--surface-2", root["--surface-2"]],
    ["--surface-3", root["--surface-3"]],
    ["--sunken", root["--sunken"]],
    ["--card-bg", root["--card-bg"]],
    ["--activity-rail", "#eee4d8"],
  ];
  for (const role of rootTextRoles) {
    for (const [backgroundName, background] of rootBackgrounds) {
      assertContrast({
        foreground: root[role],
        background,
        label: `orange root ${role} on ${backgroundName}`,
      });
    }
  }

  const darkTextRoles = ["--text", "--text-soft", "--text-muted", "--text-faint", "--accent", "--ok", "--pending"];
  const darkBackgrounds = [
    ["--surface-1", dark["--surface-1"]],
    ["--surface-2", dark["--surface-2"]],
    ["--surface-3", dark["--surface-3"]],
    ["--accent-soft", dark["--accent-soft"]],
  ];
  for (const role of darkTextRoles) {
    for (const [backgroundName, background] of darkBackgrounds) {
      assertContrast({
        foreground: dark[role],
        background,
        label: `orange dark ${role} on ${backgroundName}`,
      });
    }
  }

  assertContrast({
    foreground: "#fffaf5",
    background: "#bf4822",
    label: "orange selected workspace text",
  });
  assertContrast({
    foreground: "#fff1d5",
    background: "#bf4822",
    label: "orange selected workspace activity text",
  });
  assertContrast({
    foreground: "#fff",
    background: "#bf4822",
    label: "orange primary button text",
  });

  for (const role of ["--comparison-local", "--comparison-deviation", "--comparison-cost"]) {
    for (const [backgroundName, background] of [["--bg", root["--bg"]], ["--surface-1", root["--surface-1"]]]) {
      assertContrast({
        foreground: root[role],
        background,
        label: `orange chart ${role} on ${backgroundName}`,
        minimum: 3,
      });
    }
  }
});

test("orange desktop Workspace header uses the sidebar as its background", async () => {
  const css = await readFile(new URL("../../assets/web-app/themes/orange/theme.css", import.meta.url), "utf8");
  const header = parseCssVariables(css, 'html[data-theme="orange"][data-view="chat"]:not([data-surface="mobile"]) .task-rail > .task-rail-head');

  assert.equal(header["--dialog-header-fill"], "transparent");
  assert.doesNotMatch(css, /\.task-rail-head\s+\.task-rail-title\s*\{\s*color:\s*var\(--dialog-text\)/u);
});

test("orange draws one selected Stream border", async () => {
  const shellCss = await readFile(new URL("../../assets/web-app/styles.css", import.meta.url), "utf8");
  assert.match(
    shellCss,
    /\.stream-tab\[aria-pressed="true"\]\s+\.stream-tab-card\s*\{\s*border-color:\s*transparent\s*!important;/u,
  );
  assert.match(
    shellCss,
    /\.stream-tab\[aria-pressed="true"\]:focus-visible\s*\{\s*outline:\s*none\s*!important;/u,
  );
});

test("orange uses filled send icon and mockup scroll-down states", async () => {
  const css = await readFile(new URL("../../assets/web-app/themes/orange/theme.css", import.meta.url), "utf8");
  assert.match(css, /html\[data-theme="orange"\]\s+\.composer-send\s+svg\s+line\s*\{\s*display:\s*none;/u);
  assert.match(css, /html\[data-theme="orange"\]\s+\.composer-send\s+svg\s+path\s*\{[\s\S]*?fill:\s*currentColor;[\s\S]*?stroke:\s*none;/u);
  assert.match(css, /html\[data-theme="orange"\]\s+\.chat-scroll-count\s*\{[\s\S]*?background:\s*#c65c37;/u);
  assert.match(css, /html\[data-theme="orange"\]\s+\.chat-scroll-down\[data-working\]\s*\{[\s\S]*?border-color:\s*#efc7b3;/u);
});
