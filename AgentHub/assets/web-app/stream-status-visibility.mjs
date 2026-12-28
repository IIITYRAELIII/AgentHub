/* Пауза анимаций Stream за пределами окна.

   При двух десятках идущих потоков браузер держит столько же бесконечных
   анимаций, включая невидимые. Наблюдатель помечает карточки вне окна, а
   таблица стилей ставит их анимации на паузу. */

const CARD_SELECTOR = ".task-workspace-item, .stream-tab";

// Trace the border box clockwise, starting at the top-left tangent.
function contourPath(width, height, corners, cut, inset) {
  const x = width - inset;
  const y = height - inset;
  if (x <= inset || y <= inset) return "";
  const radii = corners.map(radius => {
    if (cut) {
      const bevel = Math.max(0, cut - (2 - Math.SQRT2) * inset);
      return [bevel, bevel];
    }
    return [
      Math.min((x - inset) / 2, Math.max(0, radius - inset)),
      Math.min((y - inset) / 2, Math.max(0, radius - inset)),
    ];
  });
  const [tl, tr, br, bl] = radii;
  const corner = ([rx, ry], endX, endY) =>
    cut || !rx || !ry ? `L ${endX} ${endY}` : `A ${rx} ${ry} 0 0 1 ${endX} ${endY}`;
  return [
    `M ${inset + tl[0]} ${inset} H ${x - tr[0]}`, corner(tr, x, inset + tr[1]),
    `V ${y - br[1]}`, corner(br, x - br[0], y),
    `H ${inset + bl[0]}`, corner(bl, inset, y - bl[1]),
    `V ${inset + tl[1]}`, corner(tl, inset + tl[0], inset), "Z",
  ].join(" ");
}

// A theme may paint its visible frame on a pseudo-element inside the button.
// Read its actual containing box and insets so compact or fixed-width tabs
// keep the same outline as their ceramic tile.
function paintedTileFrame(card, layer, owner) {
  const tile = owner === "content" ? card.querySelector(":scope > .stream-tab-card") : card;
  if (!tile) return null;
  const frame = getComputedStyle(tile, "::after");
  if (frame.content === "none") return null;
  const box = tile.getBoundingClientRect();
  const viewport = layer.getBoundingClientRect();
  const style = getComputedStyle(tile);
  const left = parseFloat(style.borderLeftWidth) + parseFloat(frame.left);
  const top = parseFloat(style.borderTopWidth) + parseFloat(frame.top);
  return {
    x: box.left - viewport.left + left, y: box.top - viewport.top + top,
    width: box.width - left - parseFloat(style.borderRightWidth) - parseFloat(frame.right),
    height: box.height - top - parseFloat(style.borderBottomWidth) - parseFloat(frame.bottom),
    cut: parseFloat(frame.getPropertyValue("--stream-frame-cut")),
    edge: parseFloat(frame.getPropertyValue("--stream-frame-edge")),
  };
}

function measureContour(card) {
  const layer = card.querySelector(":scope > .stream-effect-layer");
  if (!layer) return;
  const outline = layer.querySelector(".stream-frame-outline");
  const width = Number.parseFloat(getComputedStyle(layer).width);
  const height = Number.parseFloat(getComputedStyle(layer).height);
  if (!outline || !width || !height) return;
  const style = getComputedStyle(card);
  const cut = Number.parseFloat(style.getPropertyValue("--stream-frame-cut")) || 0;
  const corners = ["TopLeft", "TopRight", "BottomRight", "BottomLeft"]
    .map(corner => Number.parseFloat(style[`border${corner}Radius`]));
  const left = Number.parseFloat(style.borderLeftWidth);
  const top = Number.parseFloat(style.borderTopWidth);
  const tileOwner = style.getPropertyValue("--stream-frame-owner").trim();
  const frame = (tileOwner && paintedTileFrame(card, layer, tileOwner)) || {
    x: -left, y: -top,
    width: width + left + Number.parseFloat(style.borderRightWidth),
    height: height + top + Number.parseFloat(style.borderBottomWidth),
    cut, edge: 0,
  };
  const compositor = card.querySelector(":scope > .stream-run-compositor");
  // A separate painted tile or a bevel needs the exact SVG path.
  const fitted = compositor && ["nexus", "nexus-sky"].includes(document.documentElement.dataset.theme)
    && !tileOwner && !cut && frame.width > 2 && frame.height > 2;
  // The theme insets the painted edge. The SVG path traces the stroke center.
  const edgeInset = Number.parseFloat(style.getPropertyValue("--stream-run-inset")) || 0;
  // Only separated tabs share the painted perimeter with the compaction stroke.
  if (card.matches('.stream-tabs[data-stream-card-gap-mode="on"] .stream-tabs-track .stream-tab')) {
    frame.compactionInset = Math.max(frame.edge, edgeInset + 1);
  }
  const halfStroke = card.hasAttribute("data-interstream-run") ? 1.75 : 1;
  const runInset = Math.max(frame.edge, edgeInset + halfStroke);
  const innerInset = fitted && card.matches(".stream-tabs-track .stream-tab") ? 1 : 4.5;
  return { layer, outline, compositor, frame, corners, fitted, runInset, innerInset };
}

function applyContour({ layer, outline, compositor, frame, corners, fitted, runInset, innerInset }) {
  for (const [path, inset] of [[outline, runInset], [layer.querySelector(".stream-frame-inner"), innerInset]]) {
    const transform = `translate(${frame.x} ${frame.y})`;
    const strokeInset = path === outline ? inset : frame.compactionInset ?? inset;
    const d = contourPath(frame.width, frame.height, corners, frame.cut, strokeInset);
    if (path.getAttribute("transform") !== transform) path.setAttribute("transform", transform);
    if (path.getAttribute("d") !== d) path.setAttribute("d", d);
  }

  if (!compositor) return;
  if (fitted) {
    const { width } = frame;
    const side = Math.max(width, frame.height);
    compositor.style.setProperty("--stream-run-left", `${frame.x}px`);
    compositor.style.setProperty("--stream-run-top", `${frame.y}px`);
    compositor.style.setProperty("--stream-run-width", `${width}px`);
    compositor.style.setProperty("--stream-run-height", `${frame.height}px`);
    compositor.style.setProperty("--stream-run-side", `${side}px`);
    compositor.style.setProperty("--stream-run-scale-x", width / side);
    compositor.style.setProperty("--stream-run-scale-y", frame.height / side);
  }
  compositor.toggleAttribute("data-fitted", fitted);
}

function forCards(root, visit) {
  if (root.matches?.(CARD_SELECTOR)) visit(root);
  for (const card of root.querySelectorAll(CARD_SELECTOR)) visit(card);
}

function start() {
  const visible = new WeakSet();
  const pending = new Set();
  let frame = 0;
  let themeCommand;
  document.addEventListener("change", event => {
    if (event.target.matches?.("[data-theme-select], [data-theme-variant-select]")) {
      themeCommand = window.AgentHubCommandTrace?.interactionFor?.(event)?.commandId;
      requestAnimationFrame(() => { if (!frame) themeCommand = null; });
    }
  }, true);
  const fitVisible = () => {
    // Interleaving SVG writes with geometry reads forces style resolution
    // for the whole chat after each visible tab on a theme change.
    const contours = [];
    for (const candidate of pending) {
      if (!candidate.isConnected || !visible.has(candidate)) continue;
      const contour = measureContour(candidate);
      if (contour) contours.push(contour);
    }
    pending.clear();
    for (const contour of contours) applyContour(contour);
  };
  const schedule = card => {
    if (!card.isConnected || !visible.has(card)) return;
    pending.add(card);
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      const command = themeCommand;
      themeCommand = null;
      if (command) window.AgentHubCommandTrace.measure("ui-render", "theme-stream-frames", fitVisible, command);
      else fitVisible();
    });
  };
  const size = new ResizeObserver(entries => {
    for (const { target } of entries) schedule(target);
  });
  const visibility = new IntersectionObserver(entries => {
    for (const entry of entries) {
      const card = entry.target;
      if (entry.isIntersecting) {
        delete card.dataset.streamOffscreen;
        visible.add(card);
        schedule(card);
      } else {
        card.dataset.streamOffscreen = "";
        visible.delete(card);
        pending.delete(card);
      }
    }
  }, { rootMargin: "120px" });
  const observe = card => {
    size.observe(card, { box: "border-box" });
    visibility.observe(card);
  };
  const forget = card => {
    visible.delete(card);
    pending.delete(card);
    size.unobserve(card);
    visibility.unobserve(card);
  };
  forCards(document, observe);
  new MutationObserver(records => {
    for (const record of records) {
      if (record.type === "attributes") {
        forCards(record.target, schedule);
        continue;
      }
      for (const node of record.removedNodes) {
        if (node instanceof HTMLElement && !node.isConnected) forCards(node, forget);
      }
      for (const node of record.addedNodes) {
        if (node instanceof HTMLElement && node.isConnected) forCards(node, observe);
      }
    }
  }).observe(document.body, { childList: true, subtree: true, attributes: true,
    attributeFilter: ["data-interstream-run", "data-stream-card-width-mode", "data-stream-card-gap-mode", "data-current"] });
  // A theme switch can change just the corners without resizing the card.
  new MutationObserver(() => forCards(document, schedule)).observe(document.documentElement, {
    attributes: true, attributeFilter: ["data-theme", "data-theme-variant", "data-view", "data-surface"],
  });
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", start, { once: true });
} else {
  start();
}
