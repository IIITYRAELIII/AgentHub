export function localWindowPanelLevel(manifest) {
  const declares = path => manifest?.files.some(file => file.path === path);
  if (!declares("src/composition/local-window-web/panel-server.mjs")) return 0;
  if (!declares("src/composition/local-window-web/browser-entry.mjs")) return 1;
  // The domain module itself is part of the verified package closure for the
  // two-group panel; old packages that only have /hub do not claim this level.
  return declares("src/domain/local-window-panel-package.mjs") ? 3 : 2;
}
