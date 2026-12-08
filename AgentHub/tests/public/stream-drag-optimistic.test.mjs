
import assert from "node:assert/strict";
import test from "node:test";
import { launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";

test("Stream drop paints the destination before acknowledgement and rolls back a refusal", async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
    page.setDefaultTimeout(8_000);
    const data = snapshot();
    data.workspaces.push({ id: "empty", name: "Empty Workspace", kind: "project", streams: [] });
    data.boardLayout.columnOrder = ["workspace:workspace-1", "workspace:empty", "notes"];
    data.settings.streamOrderMode = "manual";
    const diagnostics = await openFixture(page, { fixtureSnapshot: data });
    await page.evaluate(() => {
      window.AgentHub.setSelection({ streamOrderMode: "manual" });
      const original = window.__fixtureBridge.postMessage.bind(window.__fixtureBridge);
      window.__fixtureBridge.postMessage = (message) => {
        if (message.action !== "move-stream") return original(message);
        window.__heldMove = structuredClone(message);
      };
      window.__finishMove = (ok) => {
        const { id, params } = window.__heldMove;
        const fixture = window.__agentHubFixture;
        if (ok) {
          const from = fixture.snapshot.workspaces[0];
          const target = fixture.snapshot.workspaces.find((item) => item.id === params.workspaceId);
          const index = from.streams.findIndex((item) => item.id === params.streamId);
          const [stream] = from.streams.splice(index, 1);
          target.streams.splice(params.beforeStreamId == null ? target.streams.length
            : target.streams.findIndex((item) => item.id === params.beforeStreamId), 0, stream);
          for (const workspace of new Set([from, target])) {
            workspace.streams.forEach((item, index) => {
              item.ordinal = index + 1;
              const task = fixture.snapshot.tasks.find((candidate) => candidate.streamId === item.id);
              Object.assign(task, { workspaceId: workspace.id, workspaceName: workspace.name, streamOrdinal: item.ordinal });
            });
          }
          fixture.snapshot.version += "-moved";
          localStorage.setItem("fixture:snapshot", JSON.stringify(fixture.snapshot));
        }
        window.__heldMove = null;
        window.dispatchEvent(new MessageEvent("message", { data: {
          type: "agenthub:control-result", id, ok, error: "Move refused",
          result: ok ? { catalogCommitted: true } : {},
        } }));
      };
    });
    const first = '[data-stream-tab-id="stream-a"]';
    const second = '[data-stream-tab-id="stream-b"]';
    const emptyWorkspace = '[data-workspace-select="empty"]';
    const tabOrder = () => page.locator("[data-stream-tabs] .stream-tab[data-stream-tab-id]").evaluateAll(
      (tabs) => tabs.map((tab) => tab.dataset.streamTabId),
    );
    const drag = (target, edge) => page.evaluate(({ first, target, edge }) => {
      const source = document.querySelector(first);
      const dataTransfer = new DataTransfer();
      source.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer }));
      const destination = document.querySelector(target);
      const rect = destination.getBoundingClientRect();
      const event = (type) => new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer,
        clientX: rect.left + rect.width * edge, clientY: rect.top + rect.height / 2 });
      destination.dispatchEvent(event("dragover"));
      const marker = destination.getAttribute("data-stream-drop-marker");
      destination.dispatchEvent(event("drop"));
      return { marker, cleared: !destination.hasAttribute("data-stream-drop-marker") };
    }, { first, target, edge });

    assert.deepEqual(await tabOrder(), ["stream-a", "stream-b"]);
    assert.deepEqual(await drag(second, 0.75), { marker: "after", cleared: true });
    assert.deepEqual(await tabOrder(), ["stream-b", "stream-a"]);
    await page.waitForFunction(() => window.__heldMove);
    assert.deepEqual(await page.evaluate(() => {
      const { streamId, workspaceId, beforeStreamId } = window.__heldMove.params;
      return { streamId, workspaceId, beforeStreamId };
    }), { streamId: "stream-a", workspaceId: "workspace-1", beforeStreamId: null });
    await page.evaluate(() => window.__finishMove(false));
    await page.waitForFunction(() => document.body.textContent.includes("Move refused"));
    assert.deepEqual(await tabOrder(), ["stream-a", "stream-b"]);

    assert.deepEqual(await drag(emptyWorkspace, 0.5), { marker: "below", cleared: true });
    assert.equal(await page.locator("[data-stream-tabs]").getAttribute("data-workspace-id"), "empty");
    assert.deepEqual(await tabOrder(), ["stream-a"]);
    await page.waitForFunction(() => window.__heldMove);
    assert.equal(await page.evaluate(() => window.__heldMove.params.workspaceId), "empty");
    await page.evaluate(() => window.__finishMove(true));
    await page.waitForFunction(() => window.__agentHubFixture.snapshot.tasks[0].workspaceId === "empty");
    await page.reload();
    await page.waitForFunction(() => document.querySelector("[data-stream-tabs]")?.dataset.workspaceId === "empty");
    assert.deepEqual(await tabOrder(), ["stream-a"]);
    assert.deepEqual(diagnostics, []);
  } finally { await browser.close(); }
});

