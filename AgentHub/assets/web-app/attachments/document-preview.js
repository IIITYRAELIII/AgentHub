(() => {
  "use strict";

  const PREVIEW_BYTES = 20 * 1024 * 1024;
  const MARKUP_BYTES = 2 * 1024 * 1024;
  const ZIP_END = 0x06054b50;
  const ZIP_DIRECTORY_ENTRY = 0x02014b50;
  const ZIP_LOCAL_ENTRY = 0x04034b50;
  const ZIP_DOCUMENT = "word/document.xml";
  const types = new Map([
    ["docx", "word"], ["pdf", "pdf"], ["md", "markdown"], ["markdown", "markdown"],
    ["htm", "html"], ["html", "html"], ["txt", "text"], ["log", "text"],
    ["csv", "text"], ["tsv", "text"], ["json", "text"], ["xml", "text"],
    ["js", "text"], ["mjs", "text"],
  ]);
  const htmlNodes = new Set([
    "article", "aside", "section", "div", "p", "span", "a", "h1", "h2", "h3", "h4", "h5", "h6",
    "em", "i", "strong", "b", "u", "s", "del", "ins", "mark", "small", "sub", "sup",
    "ol", "ul", "li", "dl", "dt", "dd", "blockquote", "pre", "code", "kbd", "hr", "br",
    "figure", "figcaption", "table", "caption", "thead", "tbody", "tfoot", "tr", "th", "td",
  ]);
  const dropHtml = new Set([
    "head", "title", "script", "link", "style", "template", "iframe", "object", "embed", "svg", "math",
    "meta", "base", "form", "input", "select", "textarea", "button", "audio", "video", "canvas",
  ]);

  function kind({ name = "", type = "" } = {}) {
    const extension = String(name).match(/\.([a-z0-9]+)$/iu)?.[1];
    if (extension && types.has(extension.toLowerCase())) return types.get(extension.toLowerCase());
    const mime = String(type).split(";", 1)[0].toLowerCase();
    if (mime === "text/html") return "html";
    if (mime === "text/markdown") return "markdown";
    if (mime === "application/pdf") return "pdf";
    if (mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") return "word";
    return mime.startsWith("text/") || ["application/json", "application/xml"].includes(mime) ? "text" : "";
  }

  function tooLarge() {
    return Object.assign(new Error("Файл слишком большой для предпросмотра. Можно скачать оригинал."), {
      statusCode: 413,
    });
  }

  function invalidWord() {
    return new Error("Не удалось прочитать документ Word.");
  }

  function maxBytes(format) {
    if (!format) return window.AgentHubPlainText.PLAIN_TEXT_PREVIEW_BYTES;
    return format === "pdf" || format === "word" ? PREVIEW_BYTES : MARKUP_BYTES;
  }

  function canPreview(attachment) {
    return Boolean(kind(attachment)) || !(Number(attachment.size) > maxBytes());
  }

  async function boundedBlob(response, limit) {
    if (Number(response.headers.get("content-length")) > limit) {
      await response.body?.cancel();
      throw tooLarge();
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body ?? []) {
      size += chunk.length;
      if (size > limit) throw tooLarge();
      chunks.push(chunk);
    }
    return new Blob(chunks, { type: response.headers.get("content-type") ?? "" });
  }

  function appendSafeHtml(output, node) {
    if (node.nodeType === Node.TEXT_NODE) {
      output.append(document.createTextNode(node.data));
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE || node.namespaceURI !== "http://www.w3.org/1999/xhtml") return;
    const tag = node.localName;
    if (dropHtml.has(tag)) return;
    const child = htmlNodes.has(tag) ? document.createElement(tag) : output;
    if (tag === "a") {
      const href = node.getAttribute("href") ?? "";
      if (/^https?:\/\//iu.test(href)) {
        child.href = href;
        child.target = "_blank";
        child.rel = "noopener noreferrer";
      }
    }
    for (const descendant of node.childNodes) appendSafeHtml(child, descendant);
    if (child !== output) output.append(child);
  }

  function htmlFragment(text) {
    const input = document.createElement("template");
    // Parse in inert template content. Only newly constructed semantic nodes
    // enter the visible document, without the input's attributes or resources.
    input.innerHTML = text;
    const output = document.createDocumentFragment();
    for (const node of input.content.childNodes) appendSafeHtml(output, node);
    return output;
  }

  function zipEnd(view) {
    const length = view.byteLength;
    for (let offset = length - 22; offset >= Math.max(0, length - 65_557); offset -= 1) {
      if (view.getUint32(offset, true) === ZIP_END
        && offset + 22 + view.getUint16(offset + 20, true) === length) return offset;
    }
    throw invalidWord();
  }

  function wordEntry(bytes, view) {
    const end = zipEnd(view);
    const count = view.getUint16(end + 10, true);
    const start = view.getUint32(end + 16, true);
    const limit = start + view.getUint32(end + 12, true);
    if (view.getUint16(end + 4, true) || view.getUint16(end + 6, true)
      || view.getUint16(end + 8, true) !== count || limit > end) throw invalidWord();
    const decoder = new TextDecoder();
    let target = null;
    let offset = start;
    for (let index = 0; index < count; index += 1) {
      if (offset + 46 > limit || view.getUint32(offset, true) !== ZIP_DIRECTORY_ENTRY) throw invalidWord();
      const nameSize = view.getUint16(offset + 28, true);
      const next = offset + 46 + nameSize + view.getUint16(offset + 30, true) + view.getUint16(offset + 32, true);
      if (next > limit) throw invalidWord();
      const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameSize));
      if (name === ZIP_DOCUMENT) {
        if (target || (view.getUint16(offset + 8, true) & 1) || view.getUint16(offset + 34, true)) throw invalidWord();
        target = {
          method: view.getUint16(offset + 10, true),
          packed: view.getUint32(offset + 20, true),
          unpacked: view.getUint32(offset + 24, true),
          offset: view.getUint32(offset + 42, true),
          limit: start,
        };
      }
      offset = next;
    }
    if (!target || offset !== limit || target.offset + 30 > start
      || view.getUint32(target.offset, true) !== ZIP_LOCAL_ENTRY) throw invalidWord();
    return target;
  }

  async function wordXml(blob) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const view = new DataView(bytes.buffer);
    const entry = wordEntry(bytes, view);
    if (entry.unpacked > MARKUP_BYTES) throw tooLarge();
    const nameSize = view.getUint16(entry.offset + 26, true);
    const start = entry.offset + 30 + nameSize + view.getUint16(entry.offset + 28, true);
    const end = start + entry.packed;
    const localName = new TextDecoder().decode(bytes.subarray(entry.offset + 30, entry.offset + 30 + nameSize));
    if (end > entry.limit || localName !== ZIP_DOCUMENT || (view.getUint16(entry.offset + 6, true) & 1)
      || view.getUint16(entry.offset + 8, true) !== entry.method) throw invalidWord();
    const part = new Blob([bytes.subarray(start, end)]);
    let result;
    if (entry.method === 0) result = part;
    else if (entry.method === 8) {
      const stream = part.stream().pipeThrough(new DecompressionStream("deflate-raw"));
      result = await boundedBlob(new Response(stream), entry.unpacked);
    } else throw invalidWord();
    if (result.size !== entry.unpacked) throw invalidWord();
    const text = await documentText(result);
    if (/<!DOCTYPE/i.test(text)) throw invalidWord();
    const xml = new DOMParser().parseFromString(text, "application/xml");
    const namespace = xml.documentElement.namespaceURI;
    if (![
      "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
      "http://purl.oclc.org/ooxml/wordprocessingml/main",
    ].includes(namespace) || xml.documentElement.localName !== "document") throw invalidWord();
    const body = [...xml.documentElement.children].find(node => node.localName === "body" && node.namespaceURI === namespace);
    if (!body) throw invalidWord();
    return body;
  }

  function appendWordInline(output, node, ns) {
    if (node.namespaceURI !== ns) return;
    if (node.localName === "t") {
      output.append(document.createTextNode(node.textContent));
      return;
    }
    if (node.localName === "tab") {
      output.append("\t");
      return;
    }
    if (node.localName === "br" || node.localName === "cr") {
      output.append(document.createElement("br"));
      return;
    }
    if (!["r", "hyperlink", "ins", "smartTag", "sdt", "sdtContent"].includes(node.localName)) return;
    let target = output;
    const props = [...node.children].find(n => n.localName === "rPr" && n.namespaceURI === ns);
    for (const [style, tag] of [["b", "strong"], ["i", "em"], ["u", "u"]]) {
      const mark = props && [...props.children].find(n => n.namespaceURI === ns && n.localName === style);
      if (!mark || ["0", "false", "off", "none"].includes(mark.getAttributeNS(ns, "val"))) continue;
      const element = document.createElement(tag);
      target.append(element);
      target = element;
    }
    for (const child of node.children) appendWordInline(target, child, ns);
  }

  function appendWordBlocks(output, nodes, ns) {
    for (const node of nodes) {
      if (node.namespaceURI !== ns) continue;
      if (node.localName === "p") {
        const properties = [...node.children].find(child => child.localName === "pPr" && child.namespaceURI === ns);
        const style = properties && [...properties.children].find(child => child.localName === "pStyle" && child.namespaceURI === ns);
        const heading = /^Heading([1-6])$/iu.exec(style?.getAttributeNS(ns, "val") ?? "");
        const paragraph = document.createElement(heading ? "h" + heading[1] : "p");
        for (const child of node.children) appendWordInline(paragraph, child, ns);
        if (!paragraph.hasChildNodes()) paragraph.append(document.createElement("br"));
        output.append(paragraph);
      } else if (node.localName === "tbl") {
        const table = document.createElement("table");
        const rows = document.createElement("tbody");
        for (const source of node.children) {
          if (source.namespaceURI !== ns || source.localName !== "tr") continue;
          const row = document.createElement("tr");
          for (const item of source.children) {
            if (item.namespaceURI !== ns || item.localName !== "tc") continue;
            const cell = document.createElement("td");
            appendWordBlocks(cell, item.children, ns);
            row.append(cell);
          }
          rows.append(row);
        }
        table.append(rows);
        output.append(table);
      }
    }
  }

  async function documentText(blob) {
    const [first, second] = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
    if (first === 0xff && second === 0xfe) return new TextDecoder("utf-16le").decode(await blob.arrayBuffer());
    if (first === 0xfe && second === 0xff) return new TextDecoder("utf-16be").decode(await blob.arrayBuffer());
    return blob.text();
  }

  function sourceContent(text, location) {
    const node = document.createElement("pre");
    node.className = "attachment-viewer-source";
    if (!location?.line) {
      node.textContent = text;
      return { node };
    }
    const source = text.replace(/\r\n?/gu, "\n");
    let start = 0;
    for (let line = 1; line < location.line; line += 1) {
      const next = source.indexOf("\n", start);
      if (next === -1) {
        node.textContent = source;
        return { node };
      }
      start = next + 1;
    }
    let end = source.indexOf("\n", start);
    let lastLine = location.line;
    while (end !== -1 && lastLine < (location.endLine ?? location.line)) {
      end = source.indexOf("\n", end + 1);
      lastLine += 1;
    }

    const firstLineOffset = location.line - 1;
    node.style.setProperty("--source-line-offset", firstLineOffset);
    node.style.setProperty("--source-line-count", lastLine - firstLineOffset);
    const highlight = document.createElement("mark");
    const stop = end === -1 ? source.length : end;
    highlight.toggleAttribute("data-trailing-blank-line", start < stop && source[stop - 1] === "\n");
    highlight.textContent = source.slice(start, stop);
    // Keep every real newline in the same inline text flow, including at the
    // highlight boundaries, so the source remains selectable verbatim.
    node.append(source.slice(0, start), highlight, source.slice(stop));
    return { node, firstLineOffset };
  }

  function sourceHighlightOffset(source, wrapped) {
    const style = getComputedStyle(source);
    const padding = parseFloat(style.paddingBlockStart);
    const lineHeight = parseFloat(style.lineHeight);
    const logicalOffset = Number(source.style.getPropertyValue("--source-line-offset"));
    let offset = logicalOffset;
    source.style.setProperty("--source-block-padding", style.paddingBlockStart);
    if (wrapped) {
      const mark = source.querySelector("mark");
      // The bounding box drops zero-width fragments, including leading blank rows.
      const fragments = mark.getClientRects();
      let firstTop = fragments[0]?.top ?? mark.getBoundingClientRect().top;
      let lastTop = firstTop;
      for (let index = 1; index < fragments.length; index += 1) {
        firstTop = Math.min(firstTop, fragments[index].top);
        lastTop = Math.max(lastTop, fragments[index].top);
      }
      const blockTop = source.getBoundingClientRect().top + source.clientTop + padding;
      // Inline fragment coordinates follow the font; round to visual rows.
      offset = Math.max(0, Math.round((firstTop - blockTop) / lineHeight));
      // The last newline has an inline fragment on the preceding row; the
      // selected blank row after it has no glyph box of its own.
      const rows = 1 + Math.round((lastTop - firstTop) / lineHeight);
      source.style.setProperty("--source-painted-line-count", rows + Number(mark.hasAttribute("data-trailing-blank-line")));
      source.style.setProperty("--source-painted-line-offset", offset);
    } else {
      source.style.removeProperty("--source-painted-line-count");
      source.style.removeProperty("--source-painted-line-offset");
    }
    return source.clientTop + padding + offset * lineHeight;
  }

  function sourceReadingAnchor(source, viewportTop) {
    const textNodes = document.createTreeWalker(source, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    function characterBounds(text, offset) {
      range.setStart(text, offset);
      range.setEnd(text, offset + 1);
      return range.getBoundingClientRect();
    }
    for (let text = textNodes.nextNode(); text; text = textNodes.nextNode()) {
      if (!text.length || characterBounds(text, text.length - 1).bottom <= viewportTop) continue;
      // Find the first visible visual row without changing the DOM or selection.
      let first = 0;
      let last = text.length - 1;
      while (first < last) {
        const middle = Math.floor((first + last) / 2);
        if (characterBounds(text, middle).bottom <= viewportTop) first = middle + 1;
        else last = middle;
      }
      const { top } = characterBounds(text, first);
      return { range, top };
    }
    return null;
  }

  async function content(blob, format, location) {
    if (blob.size > maxBytes(format)) throw tooLarge();
    if (format === "pdf") {
      if (!navigator.pdfViewerEnabled) throw new Error("Встроенный просмотрщик PDF недоступен. Можно скачать оригинал.");
      const signature = await blob.slice(0, 5).text();
      if (signature !== "%PDF-") throw new Error("Файл не является PDF.");
      return { pdf: blob.slice(0, blob.size, "application/pdf") };
    }
    if (format === "word") {
      const body = await wordXml(blob);
      const node = document.createDocumentFragment();
      appendWordBlocks(node, body.children, body.namespaceURI);
      return { node };
    }
    if (!format || format === "text") {
      const text = window.AgentHubPlainText.decodePreviewText(new Uint8Array(await blob.arrayBuffer()));
      if (text !== null) return sourceContent(text, location);
      if (!format) return null;
    }
    const text = await documentText(blob);
    if (location?.line) return sourceContent(text, location);
    if (format === "markdown") return { markdown: text };
    if (format === "html") return { node: htmlFragment(text) };
    return sourceContent(text);
  }

  window.AgentHubDocumentPreview = Object.freeze({ kind, canPreview, maxBytes, boundedBlob, content, sourceHighlightOffset, sourceReadingAnchor });
})();
