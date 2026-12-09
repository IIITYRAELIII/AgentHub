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

function leadingDividerCenter(card) {
  const group = card.parentElement;
  if (!group?.matches('.stream-tabs[data-stream-card-gap-mode="on"] .stream-tab-group')) return null;
  const divider = group.querySelector(":scope > .stream-tab-divider");
  if (divider && getComputedStyle(divider).visibility === "visible") {
    const box = divider.getBoundingClientRect();
    return box.left + box.width / 2;
  }
  // The first group owns its leading stroke. A selected inner tab uses the
  // preceding group's stroke while its own is hidden.
  const preceding = group.previousElementSibling;
  const owner = preceding ?? group;
  const edge = preceding ? "right" : "left";
  if (!owner.matches(".stream-tab-group:not([hidden])")) return null;
  const stroke = getComputedStyle(owner, preceding ? "::after" : "::before");
  if (stroke.content === "none" || stroke.visibility !== "visible") return null;
  const offset = parseFloat(stroke[edge]) + parseFloat(stroke.width) / 2;
  return owner.getBoundingClientRect()[edge] + (preceding ? -offset : offset);
}

function fitContour(card) {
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
  const runInset = Math.max(frame.edge, card.hasAttribute("data-interstream-run") ? 1.75 : 1);
  const leading = fitted ? leadingDividerCenter(card) : null;
  const leadingOutset = Number.isFinite(leading)
    ? Math.max(0, layer.getBoundingClientRect().left + frame.x + runInset - leading)
    : 0;
  for (const [path, inset, outset] of [[outline, runInset, leadingOutset], [layer.querySelector(".stream-frame-inner"), 4.5, 0]]) {
    const transform = `translate(${frame.x - outset} ${frame.y})`;
    const d = contourPath(frame.width + outset, frame.height, corners, frame.cut, inset);
    if (path.getAttribute("transform") !== transform) path.setAttribute("transform", transform);
    if (path.getAttribute("d") !== d) path.setAttribute("d", d);
  }

  if (!compositor) return;
  card.style.setProperty("--stream-run-leading-outset", `${leadingOutset}px`);
  if (fitted) {
    const width = frame.width + leadingOutset;
    const side = Math.max(width, frame.height);
    compositor.style.setProperty("--stream-run-left", `${frame.x - leadingOutset}px`);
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
  const schedule = card => {
    if (!card.isConnected || !visible.has(card)) return;
    pending.add(card);
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      for (const candidate of pending) {
        if (candidate.isConnected && visible.has(candidate)) fitContour(candidate);
      }
      pending.clear();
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
    attributes: true, attributeFilter: ["data-theme", "data-view", "data-surface"],
  });
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", start, { once: true });
} else {
  start();
}
