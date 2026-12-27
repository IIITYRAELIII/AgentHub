import { LOCAL_SESSION_COOKIE } from "../network/loopback-web-access.mjs";

const originOf = url => URL.parse(url)?.origin;
const documentUrl = url => url.split("#", 1)[0];

function cookieHeaders(headers, sessionCookie) {
  const values = [];
  let previous = "";
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === "cookie") previous = value;
    else values.push({ name, value });
  }
  const cookies = previous.split(";").map(value => value.trim()).filter(value =>
    value && !value.startsWith(`${LOCAL_SESSION_COOKIE}=`));
  values.push({ name: "Cookie", value: [...cookies, sessionCookie].join("; ") });
  return values;
}

async function observePage(page, origin) {
  const session = await page.context().newCDPSession(page);
  try {
    const { frameTree } = await session.send("Page.getFrameTree");
    const pageState = { cookie: "", pending: null, redirect: "", navigation: Promise.resolve() };
    session.on("Fetch.requestPaused", event => {
      const { requestId, request, frameId, resourceType, responseStatusCode, responseErrorReason } = event;
      let resumed;
      if (responseStatusCode !== undefined || responseErrorReason) {
        pageState.redirect = responseStatusCode >= 300 && responseStatusCode < 400 ? requestId : "";
        resumed = responseErrorReason || responseStatusCode >= 400
          ? session.send("Fetch.failRequest", { requestId, errorReason: "Aborted" })
          : session.send("Fetch.continueResponse", { requestId });
      } else {
        const mainDocument = frameId === frameTree.frame.id && resourceType === "Document";
        const localRequest = originOf(request.url) === origin;
        const pending = pageState.pending;
        const entering = mainDocument && localRequest && pending
          && (pending.document === documentUrl(request.url)
            || (pending.loading && pageState.redirect && pageState.redirect === event.redirectedRequestId));
        if (mainDocument) pageState.redirect = "";
        if (entering) {
          pending.document = "";
          pending.loading = true;
        } else if (mainDocument && !localRequest) {
          pageState.cookie = "";
          pageState.pending = null;
        }
        const cookie = (entering || pending?.loading) ? pending.cookie : pageState.cookie;
        const fromHub = frameId === frameTree.frame.id && originOf(page.url()) === origin;
        if (localRequest && cookie && (entering || fromHub)) {
          resumed = session.send("Fetch.continueRequest", {
            requestId, headers: cookieHeaders(request.headers, cookie),
            ...(mainDocument && { interceptResponse: true }),
          });
        } else resumed = session.send("Fetch.continueRequest", { requestId });
      }
      void resumed.catch(() => {}); // Navigation or closure can retire a paused request.
    });
    // Inspect other top-level documents only to retire the local authority when
    // this page leaves Hub. Cookies are added solely to requests for Hub.
    await session.send("Fetch.enable", { patterns: [
      { urlPattern: origin + "/*" },
      { resourceType: "Document" },
    ] });
    return pageState;
  } catch (error) {
    await session.detach().catch(() => {});
    throw error;
  }
}

export function createBrowserMcpLocalEntry(hub) {
  const pages = new WeakMap();
  let cookie = "";
  let confirming = null;
  const matches = url => originOf(url) === hub.origin;
  const confirm = () => {
    confirming ??= hub.agentSession(cookie).then(sessionCookie => {
      cookie = sessionCookie;
      return cookie;
    }).finally(() => { confirming = null; });
    return confirming;
  };
  return {
    matches,
    async open(page, url) {
      if (!matches(url)) throw new Error("The address is not the configured local Agent Hub.");
      // Prove the listener and obtain a session before touching the page.
      // No Playwright call log or browser context gets the bootstrap secret.
      let sessionCookie;
      try { sessionCookie = await confirm(); }
      catch { throw new Error("Could not confirm the local Agent Hub session."); }

      let observed = pages.get(page);
      if (!observed) {
        observed = observePage(page, hub.origin).catch(error => {
          pages.delete(page);
          throw error;
        });
        pages.set(page, observed);
      }
      const state = await observed;
      const navigation = state.navigation.catch(() => {}).then(async () => {
        const document = documentUrl(url);
        const pending = { document, cookie: sessionCookie, loading: false };
        state.pending = pending;
        try {
          const options = { waitUntil: "domcontentloaded" };
          if (state.cookie !== sessionCookie && documentUrl(page.url()) === document) {
            // A fragment change takes effect immediately. Load the authorized
            // document first so a refused response preserves the old route.
            await page.reload(options);
            if (page.url() !== url) await page.goto(url, options);
          } else await page.goto(url, options);
          if (state.pending === pending && pending.loading && matches(page.url())) state.cookie = sessionCookie;
        } catch {
          throw new Error("Could not open the local Agent Hub page.");
        } finally {
          state.pending = null;
        }
      });
      state.navigation = navigation;
      await navigation;
    },
  };
}
