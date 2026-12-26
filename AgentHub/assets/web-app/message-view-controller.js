(() => {
  "use strict";

  const MAX_RESPONSE_ANNOTATION_INDEX = 20;
  const DEFERRED_USER_MESSAGE_THRESHOLD = 4_000;
  const DEFERRED_USER_MESSAGE_PREVIEW_CHARS = 1_600;

  function isFinalResponsePhase(phase) {
    return phase === "final" || phase === "final_answer" || phase === "finalAnswer";
  }

  function annotationLocatorField(target) {
    return ["clientUserMessageId", "sourceOccurrenceId", "itemId"].find(key => target?.[key]);
  }

  function annotationLocatorKey(target) {
    if (target?.unresolved === true) return "unresolved";
    const field = annotationLocatorField(target);
    return field ? `${field}\u001f${target[field]}` : "";
  }

  function normalizedResponseAnnotationReferences(references) {
    const normalized = [];
    const seen = new Set();
    for (const reference of Array.isArray(references) ? references : []) {
      const index = Number(reference?.index);
      if (!Number.isSafeInteger(index) || index < 1 || index > MAX_RESPONSE_ANNOTATION_INDEX) continue;
      const key = `${index}\u001f${annotationLocatorKey(reference.target)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const position = reference?.position;
      normalized.push({ index, ...(reference.target && typeof reference.target === "object" ? { target: reference.target } : {}), ...(Number.isSafeInteger(position?.start) && Number.isSafeInteger(position?.end) && position.start >= 0
        && position.end === position.start + `Цитата ${index}`.length
        ? { position: { start: position.start, end: position.end } } : {}) });
    }
    return normalized;
  }

  function messageKey(message, index = 0) {
    const clientUserMessageId = String(message?.clientUserMessageId ?? "").trim();
    if (clientUserMessageId) return `client\u001f${clientUserMessageId}`;
    const id = String(message?.id ?? "").trim();
    if (id) return `id\u001f${id}`;
    const identity = [
      message?.provider,
      message?.threadId,
      message?.turnId,
      message?.itemId,
      message?.role,
    ].map((value) => String(value ?? "").trim());
    if (identity.some(Boolean)) return `identity\u001f${identity.join("\u001f")}`;
    return `position\u001f${index}\u001f${String(message?.role ?? "")}\u001f${String(message?.text ?? "")}`;
  }

  function messageContentSignature(message, { withDiff = false, diffText = "" } = {}) {
    const responseAnnotations = message?.role === "user" && Array.isArray(message?.responseAnnotations)
      ? message.responseAnnotations.map(citationAnnotation).filter(Boolean)
      : [];
    const rendersResponseAnnotations = responseAnnotations.length > 0;
    try {
      return JSON.stringify({
        role: message?.role ?? "",
        kind: message?.kind ?? "",
        text: message?.text ?? "",
        attachmentCaption: message?.attachmentCaption === true,
        responseAnnotations: rendersResponseAnnotations ? responseAnnotations : [],
        responseAnnotationRequest: rendersResponseAnnotations
          ? String(message?.responseAnnotationRequest ?? message?.text ?? "").trim()
          : "",
        responseAnnotationReferences: message?.role === "agent"
          && Array.isArray(message?.responseAnnotationReferences)
          ? message.responseAnnotationReferences
          : [],
        responseCitationPresentations: message?.role === "agent"
          && Array.isArray(message?.responseCitationPresentations)
          ? message.responseCitationPresentations
          : [],
        activities: message?.activities ?? [],
        activityCount: message?.activityCount ?? 0,
        activityTimeline: message?.activityTimeline,
        activityGroups: message?.activityGroups ?? [],
        attachments: message?.attachments ?? [],
        withDiff: withDiff === true,
        diffText: withDiff ? String(diffText ?? "") : "",
      });
    } catch {
      return `${messageKey(message)}\u001f${withDiff ? "diff" : "plain"}`;
    }
  }

  function citationAnnotation(item) {
    if (Number(item?.source?.version) === 3) {
      try {
        const normalized = globalThis.AgentHubMessageLifecycle?.normalizedResponseAnnotations([item]);
        return Array.isArray(normalized) && normalized.length === 1 ? normalized[0] : null;
      } catch { return null; }
    }
    return String(item?.text ?? "").trim() || String(item?.annotation ?? "").trim() ? item : null;
  }

  function responseCitationPresentations(messages, messageIndex, capture = null) {
    const values = Array.isArray(messages) ? messages : [];
    const message = values[messageIndex];
    const references = message?.role === "agent" && Array.isArray(message.responseAnnotationReferences)
      ? normalizedResponseAnnotationReferences(message.responseAnnotationReferences)
      : [];
    if (!references.length) return [];
    const scopeFields = ["provider", "threadId", "turnId"];
    const scoped = scopeFields.every(field => Boolean(message[field]));
    const anonymous = scopeFields.every(field => !message[field]);
    const sameScope = candidate => scoped
      ? scopeFields.every(field => candidate[field] === message[field])
      : anonymous && scopeFields.every(field => !candidate[field]);
    const batches = values.slice(0, messageIndex).flatMap((candidate, offset) => (
      candidate?.role === "user" && Array.isArray(candidate.responseAnnotations) && candidate.responseAnnotations.length
        && sameScope(candidate)
        ? [{ candidate, offset }] : []
    ));
    const getAnnotation = (batch, index) => citationAnnotation(batch?.candidate.responseAnnotations[index - 1]);
    const visibleAnnotation = (batch, index) => Boolean(getAnnotation(batch, index));
    const addressed = (locator) => {
      const field = annotationLocatorField(locator);
      if (!scoped || !field) return null;
      const matches = batches.filter(batch => batch.candidate[field] === locator[field]);
      return matches.length === 1 ? matches[0] : null;
    };
    const explicit = (locator, index) => {
      const id = locator?.clientUserMessageId;
      if (!scoped || locator.unresolved || !/^[A-Za-z0-9][A-Za-z0-9:._-]{0,199}$/u.test(id ?? "")) return null;
      const retained = (message.responseAnnotationBatches ?? []).filter(batch =>
        batch.index === index && batch.clientUserMessageId === id);
      if (retained.length > 1 || retained[0]?.ambiguous) return null;
      const matches = values.flatMap((candidate, offset) => candidate?.role === "user"
        && candidate.provider === message.provider && candidate.threadId === message.threadId
        && candidate.clientUserMessageId === id && (sameScope(candidate)
          || (candidate.turnId && candidate.projectionAuthority === "canonical"))
        ? [{ candidate, offset }] : []);
      if (matches.length > 1 || matches[0]?.offset >= messageIndex) return null;
      const batch = retained[0];
      const verified = batch?.provider === message.provider && batch.threadId === message.threadId
        && batch.turnId && batch.turnId !== message.turnId && batch.itemId && batch.annotation;
      if (matches.length) {
        const match = matches[0];
        if (verified && match.candidate.turnId !== batch.turnId) return null;
        return match.candidate.responseAnnotations?.length
          ? { ...match, ...(verified ? { retained: batch } : {}) } : null;
      }
      if (!verified) return null;
      const responseAnnotations = [];
      responseAnnotations[index - 1] = batch.annotation;
      return { candidate: { ...batch, responseAnnotations }, offset: -1, retained: batch };
    };
    // Old publishers copied one target onto all references, including indices
    // that target could never contain. Repair that known shape by unique index.
    const sample = references[0].target ?? capture;
    const sampleKey = annotationLocatorKey(sample);
    const oldTarget = sampleKey && !sample?.batchScoped && !capture?.byIndex ? addressed(sample) : null;
    const legacyBlanket = oldTarget && references.every(ref => annotationLocatorKey(ref.target ?? capture) === sampleKey)
      && references.some(ref => !visibleAnnotation(oldTarget, ref.index));

    const owned = new Set();
    return references.flatMap((reference) => {
      const { index } = reference;
      const indexed = capture?.byIndex?.[index - 1];
      const locator = reference.target ?? (capture?.byIndex
        ? indexed ? { ...indexed, batchScoped: true } : { unresolved: true }
        : capture);
      const eligible = batches.filter(batch => visibleAnnotation(batch, index));
      const unique = eligible.length === 1 ? eligible[0] : null;
      let target = null;
      if (locator) {
        const exact = locator.explicitBatch ? explicit(locator, index) : addressed(locator);
        if (exact && !locator.unresolved) {
          if (locator.batchScoped) target = visibleAnnotation(exact, index) ? exact : null;
          else if (legacyBlanket) target = unique;
          else if (eligible[0] === exact) target = exact;
        }
      } else target = unique;

      const annotation = getAnnotation(target, index);
      const interactive = Boolean(target && annotation);
      if (interactive) {
        const key = `${messageKey(target.candidate, target.offset)}\u001f${index}`;
        if (owned.has(key)) return [];
        owned.add(key);
      }
      const comment = String(annotation?.annotation ?? "").trim();
      const replying = annotation?.source?.version === 3;
      const quote = replying ? annotation.bodyPrefix : comment || String(target?.candidate.text ?? "").trim();
      const originalQuote = replying ? annotation.bodyPrefix : comment || String(annotation?.text ?? "").trim();
      const source = globalThis.AgentHubMessageDisclosure?.normalizedResponseAnnotationSource?.(
        annotation?.source,
      );
      return [{
        index,
        ...(reference.position ? { position: reference.position } : {}),
        label: `Цитата ${index}`,
        ...(!interactive && (locator?.explicitBatch || eligible.length > 1) ? { unavailable: true } : {}),
        quote: interactive ? quote : "",
        ...(interactive && quote !== originalQuote ? { originalQuote } : {}),
        annotation: comment,
        ...(interactive && replying ? { bodyPrefix: annotation.bodyPrefix, bodyLength: annotation.bodyLength, isTruncated: annotation.isTruncated } : {}),
        targetMessageKey: interactive ? messageKey(target.candidate, target.offset) : "",
        ...(target?.retained ? { retainedAnnotation: target.retained } : {}),
        ...(interactive && source ? { source } : {}),
        interactive,
      }];
    });
  }

  function responseCitationControl(citation) {
    const index = Number(citation?.index);
    const targetMessageKey = String(citation?.targetMessageKey ?? "").trim();
    const interactive = citation?.interactive === true
      && Number.isSafeInteger(index) && index >= 1
      && index <= MAX_RESPONSE_ANNOTATION_INDEX && Boolean(targetMessageKey);
    return {
      tagName: interactive ? "button" : "span",
      className: `msg-response-citation${interactive ? "" : " is-fallback"}`,
      interactive,
      label: String(citation?.label ?? (Number.isSafeInteger(index) ? `Цитата ${index}` : "Цитата")),
      quote: interactive ? citation?.source?.version === 3
        ? String(citation.quote ?? "") : String(citation?.quote ?? "").trim() : "",
      ...(interactive && citation?.source?.version === 3
        ? { bodyPrefix: citation.bodyPrefix, bodyLength: citation.bodyLength, isTruncated: citation.isTruncated } : {}),
      ...(interactive && citation?.originalQuote ? { originalQuote: citation.originalQuote } : {}),
      ...(citation?.unavailable ? { unavailable: "Не удалось однозначно определить цитату" } : {}),
      ...(interactive ? { index, targetMessageKey } : {}),
    };
  }

  function responseAnnotationCardControl(annotation) {
    const source = globalThis.AgentHubMessageDisclosure?.normalizedResponseAnnotationSource?.(
      annotation?.source,
    );
    return {
      tagName: source ? "button" : "div",
      interactive: Boolean(source),
      ...(source ? { source } : {}),
    };
  }

  function withoutResponseCitationFallbacks(value, references) {
    let lines = String(value ?? "").replace(/\r\n?/gu, "\n").split("\n");
    for (const reference of normalizedResponseAnnotationReferences(references)) {
      const index = Number(reference?.index);
      const label = `Цитата ${index}`;
      const position = lines.findIndex((line) => line.trim() === label);
      if (position >= 0) lines.splice(position, 1);
    }
    while (lines[0] === "") lines = lines.slice(1);
    return lines.join("\n");
  }

  function responseCitationSegments(value, citations) {
    const text = String(value ?? "").replace(/\r\n?/gu, "\n").trim();
    const positioned = [];
    const unpositioned = [];
    for (const citation of Array.isArray(citations) ? citations : []) {
      const { start, end } = citation?.position ?? {};
      if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end === start + `Цитата ${citation.index}`.length
        && text.slice(start, end) === `Цитата ${citation.index}`) positioned.push(citation);
      else unpositioned.push(citation);
    }
    positioned.sort((a, b) => a.position.start - b.position.start);
    const conflicting = new Set();
    for (let index = 1; index < positioned.length; index += 1) {
      if (positioned[index].position.start < positioned[index - 1].position.end) {
        conflicting.add(positioned[index - 1]);
        conflicting.add(positioned[index]);
      }
    }
    const segments = [];
    let offset = 0;
    for (const citation of positioned) {
      if (conflicting.has(citation)) continue;
      segments.push({ text: text.slice(offset, citation.position.start) }, { citation });
      offset = citation.position.end;
    }
    segments.push({ text: text.slice(offset) });
    return { segments, unpositioned };
  }

  function messageTimestampLabel(value, nowValue = Date.now()) {
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return "";
    const time = date.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
    const now = new Date(nowValue);
    const today = Number.isFinite(now.getTime())
      && date.getFullYear() === now.getFullYear()
      && date.getMonth() === now.getMonth()
      && date.getDate() === now.getDate();
    const language = window.AgentHubInterfaceLanguage;
    if (language && language.language() !== "ru") {
      const clock = { hour: "2-digit", minute: "2-digit" };
      return language.formatDate(date, today ? clock : { ...clock, year: "numeric", month: "2-digit", day: "2-digit" });
    }
    if (today) return time;
    const day = String(date.getDate()).padStart(2, "0");
    const month = String(date.getMonth() + 1).padStart(2, "0");
    return `${day}.${month}.${date.getFullYear()} ${time}`;
  }

  function timestampMs(value) {
    if (value instanceof Date) return value.getTime();
    if (typeof value === "number") return Number.isFinite(value) ? value : Number.NaN;
    return Date.parse(String(value ?? ""));
  }

  function turnDurationLabel(startedAt, completedAt) {
    const startedAtMs = timestampMs(startedAt);
    const completedAtMs = timestampMs(completedAt);
    if (!Number.isFinite(startedAtMs) || !Number.isFinite(completedAtMs) || completedAtMs < startedAtMs) {
      return "";
    }
    const totalMinutes = Math.floor((completedAtMs - startedAtMs) / 60_000);
    const { text } = window.AgentHubInterfaceLanguage ?? {};
    if (totalMinutes < 1) return text?.("chat.duration.underMinute") ?? "<1 мин";
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    if (!hours) return text?.("chat.duration.minutes", { minutes }) ?? `${minutes} мин`;
    if (!minutes) return text?.("chat.duration.hours", { hours }) ?? `${hours} ч`;
    return text?.("chat.duration.hoursMinutes", { hours, minutes }) ?? `${hours} ч ${minutes} мин`;
  }

  function composerFollowUpMode(_task, { steerWhileRunning = false } = {}) {
    return steerWhileRunning ? "steer" : "queue";
  }

  function messageCopyRequest(message) {
    if (!["user", "agent", "assistant"].includes(String(message?.role ?? ""))) return null;
    const text = String(message?.text ?? "");
    if (!text.trim()) return null;
    return { text, successMessage: "Сообщение скопировано" };
  }

  function codeBlockCopyRequest(value) {
    const source = String(value ?? "");
    const fenced = source.match(/^\s*```[^\r\n]*\r?\n([\s\S]*?)(?:\r?\n\s*```\s*)?$/u);
    const text = fenced ? fenced[1] : source;
    if (!text) return null;
    return { text, successMessage: "Блок скопирован" };
  }

  function deferredQueueIsAutomaticallyWaiting(entry) {
    return entry?.state === "paused" && entry.manualPaused !== true
      && ["provider-thread-active", "provider-temporarily-unavailable"].includes(entry.waitReason);
  }

  function deferredQueueCounts(entries) {
    const counts = { pending: 0, starting: 0, queued: 0, paused: 0 };
    for (const entry of Array.isArray(entries) ? entries : []) {
      if (entry?.state === "pending") counts.pending += 1;
      else if (entry?.state === "paused" && !deferredQueueIsAutomaticallyWaiting(entry)) counts.paused += 1;
      else if (["dispatching", "steering"].includes(entry?.state)) counts.starting += 1;
      else counts.queued += 1;
    }
    return counts;
  }

  function markdownFenceStart(line) {
    const match = String(line ?? "").match(/^\s*(`{3,}|~{3,})([\w+-]*)\s*$/u);
    return match ? { marker: match[1], language: match[2] } : null;
  }

  function markdownFenceEnd(line, fence) {
    const marker = String(line ?? "").trim();
    return marker.length >= fence.marker.length
      && [...marker].every((character) => character === fence.marker[0]);
  }

  function markdownDetailsAt(lines, index) {
    // Recognize only the disclosure structure. Source attributes are never DOM
    // attributes; every other HTML fragment still goes through text rendering.
    const opening = String(lines[index] ?? "").match(/^\s*<details(?:\s+[^<>]*)?>\s*(.*)$/iu);
    if (!opening) return null;
    let cursor = index;
    let header = opening[1];
    if (!header) {
      cursor += 1;
      while (cursor < lines.length && !lines[cursor].trim()) cursor += 1;
      header = String(lines[cursor] ?? "").trim();
    }
    const summaryOpening = header.match(/^<summary(?:\s+[^<>]*)?>(.*)$/iu);
    if (!summaryOpening) return null;
    const summaryLines = [];
    let summaryLine = summaryOpening[1];
    let summaryEnd;
    while (!(summaryEnd = summaryLine.match(/^(.*?)<\/summary>\s*(.*)$/iu))) {
      if (/^\s*<\/details>\s*$/iu.test(summaryLine) || cursor + 1 >= lines.length) return null;
      summaryLines.push(summaryLine);
      summaryLine = lines[++cursor];
    }
    const summary = [...summaryLines, summaryEnd[1]].join("\n").trim();
    const inlineClose = summaryEnd[2].match(/^(.*?)<\/details>\s*$/iu);
    if (inlineClose) return { summary, body: inlineClose[1], nextIndex: cursor + 1 };
    const body = summaryEnd[2] ? [summaryEnd[2]] : [];
    let depth = 1;
    let fence = null;
    for (cursor += 1; cursor < lines.length; cursor += 1) {
      const line = lines[cursor];
      if (fence) {
        if (markdownFenceEnd(line, fence)) fence = null;
      } else {
        fence = markdownFenceStart(line);
        if (!fence) {
          if (/^\s*<details(?:\s+[^<>]*)?>/iu.test(line)
            && !/<\/details>\s*$/iu.test(line)) depth += 1;
          if (/^\s*<\/details>\s*$/iu.test(line)) {
            depth -= 1;
            if (depth === 0) return { summary, body: body.join("\n"), nextIndex: cursor + 1 };
          }
        }
      }
      body.push(line);
    }
    return null;
  }

  function standaloneInlineCode(value) {
    const match = String(value ?? "").match(/^\s*`([^`\r\n]+)`\s*$/u);
    return match ? match[1] : null;
  }

  function markdownLinkToken(token) {
    const parts = token.match(/^!?\[([^\]\n]*)\]\(([^\n]+)\)$/u);
    if (!parts) return null;
    const destination = parts[2];
    const title = destination.endsWith('"')
      ? /(\S)\s+"((?:[^"\\]|\\[^\n])*)"$/u.exec(destination)
      : null;
    return {
      label: parts[1],
      destination: title ? destination.slice(0, title.index + title[1].length) : destination,
      title: title?.[2].replace(/\\(["\\])/gu, "$1") || null,
    };
  }

  function markdownLinkLiteral(prefix) {
    return (prefix.match(/\\+$/u)?.[0].length ?? 0) % 2 === 1 || prefix.endsWith("!");
  }

  function markdownTableCells(line) {
    const source = String(line ?? "").trim();
    if (!source.includes("|")) return null;
    const cells = [];
    let cell = "";
    let code = false;
    for (let index = 0; index < source.length; index += 1) {
      const character = source[index];
      if (character === "\\" && source[index + 1] === "|") {
        cell += "|";
        index += 1;
        continue;
      }
      if (character === "`") code = !code;
      if (character === "|" && !code) {
        cells.push(cell.trim());
        cell = "";
      } else {
        cell += character;
      }
    }
    cells.push(cell.trim());
    if (source.startsWith("|")) cells.shift();
    if (source.endsWith("|")) cells.pop();
    return cells.length >= 2 ? cells : null;
  }

  function markdownTableAt(lines, index) {
    const headers = markdownTableCells(lines[index]);
    const delimiters = markdownTableCells(lines[index + 1]);
    if (!headers || !delimiters || headers.length !== delimiters.length) return null;
    if (!delimiters.every((cell) => /^:?-{3,}:?$/u.test(cell.replace(/\s/gu, "")))) return null;
    const alignments = delimiters.map((cell) => {
      const value = cell.replace(/\s/gu, "");
      if (value.startsWith(":") && value.endsWith(":")) return "center";
      if (value.endsWith(":")) return "right";
      return "left";
    });
    const rows = [];
    let nextIndex = index + 2;
    while (nextIndex < lines.length && lines[nextIndex].trim()) {
      const row = markdownTableCells(lines[nextIndex]);
      if (!row) break;
      rows.push(headers.map((_, cellIndex) => row[cellIndex] ?? ""));
      nextIndex += 1;
    }
    return { headers, alignments, rows, nextIndex };
  }

  function technicalTailLine(line) {
    const match = String(line ?? "").match(/^\s*(?:[-*]\s+)?runtime\s*[:—-]\s*(?:`([^`]+)`|(\S+))(.*)$/iu);
    if (!match) return null;
    return {
      label: "RUNTIME",
      value: String(match[1] ?? match[2] ?? "").trim(),
      note: String(match[3] ?? "").replace(/^\s*[,;—-]?\s*/u, "").trim(),
    };
  }

  function markdownResultLinks(source) {
    const marker = '"hub-result"';
    const results = [];
    function inline(text) {
      if (!text.includes(marker)) return;
      for (const { index, token } of inlineMarkdownTokens(text)) {
        if (!token.includes(marker)) continue;
        if (token.startsWith("*")) {
          const width = token.startsWith("**") ? 2 : 1;
          inline(token.slice(width, -width));
        } else if (token.startsWith("[") && !markdownLinkLiteral(text.slice(0, index))
          && markdownLinkToken(token)?.title === "hub-result") {
          results.push(token);
        }
      }
    }
    function blocks(text, depth = 0) {
      if (!text.includes(marker)) return;
      const lines = text.replace(/\r\n?/gu, "\n").split("\n");
      for (let index = 0; index < lines.length;) {
        const line = lines[index];
        const fence = markdownFenceStart(line);
        if (fence) {
          index += 1;
          while (index < lines.length && !markdownFenceEnd(lines[index], fence)) index += 1;
          index += 1;
          continue;
        }
        const details = depth < 32 ? markdownDetailsAt(lines, index) : null;
        if (details) {
          inline(details.summary);
          blocks(details.body, depth + 1);
          index = details.nextIndex;
          continue;
        }
        const table = line.includes("|") ? markdownTableAt(lines, index) : null;
        if (table) {
          for (const cells of [table.headers, ...table.rows]) cells.forEach(inline);
          index = table.nextIndex;
          continue;
        }
        if (line.includes(marker) && !technicalTailLine(line)) inline(line);
        index += 1;
      }
    }
    blocks(String(source ?? ""));
    return results;
  }

  // Code delimiters must be whole backtick runs of the same length.
  const inlinePattern = /:codex-file-citation\{[^}\n]+\}|(?<!\x60)(\x60+)(?!\x60)[^\n]*?(?<!\x60)\1(?!\x60)|\*\*[^*\n]+\*\*|\*[^*\n]+\*|(?:!\[[^\]\n]*|\[[^\]\n]+)\]\((?:<[^>\n]+>(?:[^\S\n]+"hub-result")?|[^)\n]+)\)/gu;
  // A pasted route owns any stars in its ID. Code and explicit links that start earlier still win.
  const ruleRoute = /(?<=^|[\s(<"'«“\[])#\/context\/rule\/[^\s/?#<>"\],;:»”]+(?=$|[\s<>"\],;:»”])/u;
  const userInlinePattern = new RegExp(ruleRoute.source + "|" + inlinePattern.source, "gu");

  function inlineMarkdownTokens(value, end = Infinity, userRuleLinks = false) {
    const text = String(value ?? "");
    const pattern = userRuleLinks ? userInlinePattern : inlinePattern;
    if (end >= text.length) {
      return Array.from(text.matchAll(pattern), match => ({ index: match.index, token: match[0] }));
    }

    // Only try starts in the preview, but match against the original text so
    // the cutoff cannot turn the contents of an incomplete token into markup.
    const tokenAt = new RegExp(pattern.source, "uy");
    const tokens = [];
    for (const { index } of text.slice(0, end).matchAll(/[:\x60*!\[#]/gu)) {
      if (index < tokenAt.lastIndex) continue;
      tokenAt.lastIndex = index;
      const match = tokenAt.exec(text);
      if (!match) continue;
      if (tokenAt.lastIndex > end) break;
      tokens.push({ index, token: match[0] });
    }
    return tokens;
  }

  function messageDisclosurePresentation(expanded) {
    return expanded
      ? { label: "Свернуть", icon: "caret-up" }
      : { label: "Показать ещё", icon: "caret-down" };
  }

  function deferredUserMessagePreview(message) {
    if (message?.role !== "user") return null;
    const annotations = Array.isArray(message?.responseAnnotations) ? message.responseAnnotations : [];
    const text = annotations.length
      ? [
          ...annotations.flatMap((item, index) => [
            `Цитата ${index + 1}`,
            String(item?.text ?? "").trim(),
            String(item?.annotation ?? "").trim(),
          ]),
          String(message?.responseAnnotationRequest ?? message?.text ?? "").trim(),
        ].filter(Boolean).join("\n")
      : String(message?.text ?? "");
    if (message.kind === "interstream") {
      const sourceLine = text.trimStart().split(/\r\n?|\n/u, 1)[0];
      return { text: sourceLine.slice(0, DEFERRED_USER_MESSAGE_PREVIEW_CHARS).trimEnd(), sourceLine };
    }
    if (text.length < DEFERRED_USER_MESSAGE_THRESHOLD) return null;
    const head = text.slice(0, DEFERRED_USER_MESSAGE_PREVIEW_CHARS);
    const newline = head.lastIndexOf("\n");
    const space = head.lastIndexOf(" ");
    const boundary = Math.max(newline, space);
    const preview = head.slice(
      0,
      boundary >= Math.floor(DEFERRED_USER_MESSAGE_PREVIEW_CHARS * 0.75) ? boundary : head.length,
    ).trimEnd();
    return { text: `${preview}\n…` };
  }

  function createDeferredDisclosureController(details, content, renderContent) {
    if (!details || typeof details.addEventListener !== "function") {
      throw new TypeError("details must support addEventListener");
    }
    if (!content || typeof content.replaceChildren !== "function") {
      throw new TypeError("content must support replaceChildren");
    }
    if (typeof renderContent !== "function") throw new TypeError("renderContent must be a function");
    let render = renderContent;
    let materialized = false;

    const sync = () => {
      if (details.open === true) {
        if (!materialized) {
          render(content);
          materialized = true;
        }
        return;
      }
      if (!materialized) return;
      content.replaceChildren();
      materialized = false;
    };
    const update = (nextRender) => {
      if (typeof nextRender !== "function") throw new TypeError("renderContent must be a function");
      render = nextRender;
      if (materialized) {
        content.replaceChildren();
        materialized = false;
      }
      sync();
    };

    details.addEventListener("toggle", sync);
    sync();
    return Object.freeze({
      get materialized() {
        return materialized;
      },
      sync,
      update,
      dispose() {
        details.removeEventListener("toggle", sync);
      },
    });
  }

  function extractTechnicalTails(value) {
    const source = String(value ?? "");
    // Preserve complete link-bearing lines before sentence splitting: a URL's
    // dots are not prose boundaries, and its label may itself contain a hash.
    const linkLines = new Set(source.split("\n").filter((line) =>
      inlineMarkdownTokens(line).some(({ token }) => token.startsWith("[") || token.startsWith("!["))));
    const tokenPattern = /runtime\s*(?:[:—–-]\s*)?(?:`([^`\r\n]+)`|(\d{12,}-[\p{L}\p{N}_-]+|[0-9a-f]{7,40}))/giu;
    const rows = [];
    const kept = [];
    const segments = source.split(/(\n)/u).flatMap((line) => linkLines.has(line)
      ? [line] : line.match(/[^.!?\n]+[.!?]*|[.!?]+|\n/gu) ?? []);
    for (const segment of segments) {
      if (linkLines.has(segment)) {
        kept.push(segment);
        continue;
      }
      const matches = Array.from(segment.matchAll(tokenPattern));
      if (!matches.length) {
        kept.push(segment);
        continue;
      }
      const note = segment.replace(tokenPattern, "")
        .replace(/^[\s,;:—–-]+/gu, "")
        .replace(/[ \t]+/gu, " ")
        .trim();
      matches.forEach((match, index) => rows.push({
        label: "RUNTIME",
        value: String(match[1] ?? match[2] ?? "").trim(),
        note: index === matches.length - 1 ? note : "",
      }));
    }
    const text = kept.join("")
      .replace(/[ \t]+\n/gu, "\n")
      .replace(/\n[ \t]+/gu, "\n")
      .replace(/[ \t]{2,}/gu, " ")
      .trim();
    return { text, rows };
  }

  function messageTechnicalContent(role, value) {
    const text = String(value ?? "");
    if (!["agent", "assistant"].includes(String(role ?? ""))) return { text, rows: [] };
    return extractTechnicalTails(text);
  }

  function normalizeSystemEventText(value) {
    const text = String(value ?? "").trim();
    if (!/св[её]рт/iu.test(text)) return text;
    const transition = text.match(/(\d+(?:[.,]\d+)?%)\s*(?:->|>|→)\s*(\d+(?:[.,]\d+)?%)/u);
    if (!transition) return text;
    return `Свёртка контекста · ${transition[1]} → ${transition[2]}`;
  }

  function claimKeyedChildrenOwner(container, ownerKey) {
    if (!container || !container.dataset || typeof container.removeChild !== "function") {
      throw new TypeError("container must expose dataset and removeChild");
    }
    const nextOwnerKey = String(ownerKey ?? "");
    const previousOwnerKey = String(container.dataset.messageOwnerKey ?? "");
    if (previousOwnerKey === nextOwnerKey) return false;
    if (typeof container.replaceChildren === "function") container.replaceChildren();
    else while ((container.children?.length ?? 0) > 0) {
      container.removeChild(container.children[container.children.length - 1]);
    }
    container.dataset.messageOwnerKey = nextOwnerKey;
    return true;
  }

  function messageOwnsDeferredQueue(message) {
    if (message?.role !== "user" || message?.providerAccepted === true) return false;
    const projectionState = String(message?.projectionState ?? "").trim();
    if (["active", "completed", "failed", "cancelled"].includes(projectionState)) return false;
    if (projectionState === "optimistic") return false;
    if (["queued", "unknown"].includes(projectionState)) return true;
    return [
      "preparing",
      "sending",
      "steering",
      "queued",
      "deferred",
      "unconfirmed",
      "rejected",
    ].includes(String(message?.deliveryState ?? "").trim());
  }

  function conversationSurfaceMessages(messages) {
    return (Array.isArray(messages) ? messages : []).filter((message) => (
      !messageOwnsDeferredQueue(message)
    ));
  }

  function messageTailWindow(messages, limit = 80) {
    const values = Array.isArray(messages) ? messages : [];
    const maximum = Math.max(1, Number(limit) || 80);
    return values.length > maximum ? values.slice(-maximum) : values;
  }

  function messageTailPagination(messageCount, visibleLimit = 40, pageSize = 40) {
    const loadedCount = Number.isSafeInteger(Number(messageCount))
      ? Math.max(0, Number(messageCount))
      : 0;
    const requestedLimit = Math.max(1, Number(visibleLimit) || 40);
    const requestedPageSize = Math.max(1, Number(pageSize) || 40);
    const visibleCount = Math.min(loadedCount, requestedLimit);
    const hiddenCount = Math.max(0, loadedCount - visibleCount);
    return {
      loadedCount,
      visibleCount,
      hiddenCount,
      nextCount: Math.min(hiddenCount, requestedPageSize),
    };
  }

  function resolvedMessageCount(loadedCount, totalCount) {
    const loaded = Number.isSafeInteger(Number(loadedCount))
      ? Math.max(0, Number(loadedCount))
      : 0;
    const total = Number.isSafeInteger(Number(totalCount))
      ? Math.max(0, Number(totalCount))
      : 0;
    return Math.max(loaded, total);
  }

  function localizeTurnText(element, key, fallback) {
    element.setAttribute("data-i18n", key);
    element.textContent = window.AgentHubInterfaceLanguage?.text(key) ?? fallback;
  }

  const renderedTurnStatus = new WeakMap();

  function syncTurnStatus(head, message) {
    if (!head) return;
    const status = message?.role === "agent" && message?.kind !== "subagent"
      ? message.projectionState : null;
    const interrupted = message?.localExecutionInterrupted === true && !(message.terminalRevision > 0);
    const presentation = interrupted ? "interrupted" : ["cancelled", "failed"].includes(status) ? status : null;
    const failureCode = presentation === "failed" ? message.terminalFailureCode : null;
    const failureDetail = presentation === "failed" ? message.terminalFailureDetail : null;
    const previous = renderedTurnStatus.get(head);
    if (previous?.presentation === presentation && previous.failureCode === failureCode
      && previous.failureDetail === failureDetail) return;
    renderedTurnStatus.set(head, { presentation, failureCode, failureDetail });
    let label = head.querySelector("[data-turn-status]");
    let reason = head.querySelector(".msg-turn-failure-reason");
    if (!interrupted && status !== "cancelled" && status !== "failed") {
      label?.remove();
      reason?.remove();
      return;
    }
    if (!label) {
      label = head.ownerDocument.createElement("span");
      label.className = "msg-turn-status";
      head.append(label);
    }
    label.setAttribute("data-turn-status", interrupted ? "interrupted" : status);
    if (interrupted) localizeTurnText(label, "chat.status.interrupted", "Прерван");
    else if (status === "failed") localizeTurnText(label, "chat.status.failed", "Ошибка");
    else localizeTurnText(label, "chat.status.stopped", "Остановлен");
    if (interrupted || status === "cancelled") {
      reason?.remove();
      return;
    }
    const technical = failureDetail;
    let detail = technical;
    let detailKey;
    if (failureCode === "cyber_policy") {
      detailKey = "chat.failure.policy";
      detail = "Codex отклонил запрос по правилам кибербезопасности.";
    } else if (failureCode === "api_key_spend_limit_exceeded") {
      detailKey = "chat.failure.spendLimit";
      detail = "Достигнут лимит расходов API-ключа (api_key_spend_limit_exceeded)";
    } else if (typeof technical === "string") {
      if (/\b(?:timed?\s*out|timeout|deadline exceeded|HTTP (?:408|504))\b/iu.test(technical)) {
        detailKey = "chat.failure.timeout";
        detail = "Провайдер не ответил вовремя";
      } else if (/\b(?:rate limit|too many requests|HTTP 429)\b/iu.test(technical)) {
        detailKey = "chat.failure.rateLimit";
        detail = "Достигнут лимит запросов провайдера";
      } else if (/\b(?:overloaded|service unavailable|HTTP (?:503|529))\b/iu.test(technical)) {
        detailKey = "chat.failure.unavailable";
        detail = "Провайдер временно недоступен";
      } else if (/\b(?:unauthorized|authentication failed|HTTP (?:401|403))\b/iu.test(technical)) {
        detailKey = "chat.failure.authorization";
        detail = "Провайдер отклонил авторизацию";
      } else if (/\b(?:stream disconnected|connection (?:reset|closed|lost|refused)|socket hang up)\b/iu.test(technical)) {
        detailKey = "chat.failure.disconnected";
        detail = "Соединение с провайдером оборвалось";
      }
    }
    if (!detail) {
      reason?.remove();
      return;
    }
    if (!reason) {
      reason = head.ownerDocument.createElement("div");
      reason.className = "msg-turn-failure-reason";
      head.append(reason);
    }
    reason.replaceChildren();
    const summaryText = head.ownerDocument.createElement("span");
    if (detailKey) localizeTurnText(summaryText, detailKey, detail);
    else summaryText.textContent = detail;
    reason.append(summaryText);
    if (technical && technical !== detail) {
      const details = head.ownerDocument.createElement("details");
      const summary = head.ownerDocument.createElement("summary");
      localizeTurnText(summary, "chat.failure.technicalDetails", "Технические детали");
      details.append(summary, technical);
      reason.append(details);
    }
  }

  function sameRenderedMessage(left, right) {
    if (left === right) return true;
    if (messageContentSignature(left) !== messageContentSignature(right)) return false;
    return [
      "id",
      "turnId",
      "itemId",
      "deliveryState",
      "author",
      "time",
      "delivery",
      "failed",
      "provider",
      "threadId",
      "terminalRevision",
      "localExecutionInterrupted",
      "projectionState",
      "terminalFailureCode",
      "terminalFailureDetail",
      "model",
      "agentThreadId",
    ].every((field) => left?.[field] === right?.[field]);
  }

  function prependedMessageCount(previous, next) {
    const before = Array.isArray(previous) ? previous : [];
    const after = Array.isArray(next) ? next : [];
    const added = after.length - before.length;
    if (added <= 0) return 0;
    for (let index = 0; index < before.length; index += 1) {
      const previousMessage = before[index];
      const nextMessage = after[added + index];
      if (messageKey(previousMessage, index) !== messageKey(nextMessage, added + index)) return 0;
      if (!sameRenderedMessage(previousMessage, nextMessage)) return 0;
    }
    return added;
  }

  function reconcilePrependedKeyedChildren(
    container,
    prefixSpecs,
    expectedExistingKeys,
    createNode,
  ) {
    if (!container || typeof container.insertBefore !== "function") {
      throw new TypeError("container must support insertBefore");
    }
    if (typeof createNode !== "function") throw new TypeError("createNode must be a function");
    const specs = Array.isArray(prefixSpecs) ? prefixSpecs : [];
    const expected = Array.isArray(expectedExistingKeys) ? expectedExistingKeys : [];
    const children = Array.from(container.children ?? []);
    if (!specs.length || children.length !== expected.length) return null;
    if (children.some((child, index) => (
      String(child?.dataset?.messageKey ?? "") !== String(expected[index] ?? "")
    ))) return null;
    const occupied = new Set(expected.map((key) => String(key ?? "")));
    for (const spec of specs) {
      const key = String(spec?.key ?? "");
      if (!key || occupied.has(key)) return null;
      occupied.add(key);
    }

    const reference = children[0] ?? null;
    const created = [];
    for (const [index, spec] of specs.entries()) {
      const node = createNode(spec, index);
      node.dataset.messageKey = String(spec.key ?? "");
      node.dataset.messageContentSignature = String(spec.signature ?? "");
      container.insertBefore(node, reference);
      created.push(node);
    }
    return created;
  }

  function captureMarkdownDetailsState(root) {
    return Array.from(root?.querySelectorAll?.("details.markdown-details") ?? [], (node) => ({
      source: node.agentHubMarkdownDetailsSource,
      open: node.open,
    }));
  }

  function restoreMarkdownDetailsState(root, previous) {
    Array.from(root?.querySelectorAll?.("details.markdown-details") ?? []).forEach((node, index) => {
      // Visual state is scoped to the already-keyed message and exact unchanged
      // disclosure occurrence. Equal content never establishes message identity.
      if (previous[index]?.source && previous[index].source === node.agentHubMarkdownDetailsSource) {
        node.open = previous[index].open;
      }
    });
  }

  function reconcileKeyedChildren(container, specs, createNode, updateNode = () => {}) {
    if (!container || typeof container.insertBefore !== "function") {
      throw new TypeError("container must support insertBefore");
    }
    if (typeof createNode !== "function") throw new TypeError("createNode must be a function");
    const values = Array.isArray(specs) ? specs : [];
    const existing = new Map();
    for (const child of Array.from(container.children ?? [])) {
      const key = String(child?.dataset?.messageKey ?? "");
      if (key && !existing.has(key)) existing.set(key, child);
    }

    const children = values.map((spec, index) => {
      const key = String(spec?.key ?? "");
      const signature = String(spec?.signature ?? "");
      const previous = existing.get(key);
      existing.delete(key);
      if (previous && String(previous.dataset?.messageContentSignature ?? "") === signature) {
        updateNode(previous, spec, index);
        return previous;
      }
      const disclosureState = captureMarkdownDetailsState(previous);
      const turnHistoryWasOpen = previous?.querySelector?.("details[data-turn-history]")?.open;
      const node = createNode(spec, index, previous);
      const turnHistory = node.querySelector?.("details[data-turn-history]");
      if (turnHistory && turnHistoryWasOpen) turnHistory.open = true;
      restoreMarkdownDetailsState(node, disclosureState);
      node.dataset.messageKey = key;
      node.dataset.messageContentSignature = signature;
      return node;
    });

    // Remove expired window entries before placing children so an append that
    // drops the oldest entry does not move every surviving message node.
    const retained = new Set(children);
    for (const child of Array.from(container.children ?? [])) {
      if (!retained.has(child)) container.removeChild(child);
    }
    for (const [index, node] of children.entries()) {
      const current = container.children?.[index] ?? null;
      if (current !== node) container.insertBefore(node, current);
    }
  }

  // Clipboard text is a projection of the selected DOM, never a replacement
  // for quote offsets or the message's canonical Markdown.
  function messageSelectionClipboard(surface, range) {
    if (!surface || !range || range.collapsed) return null;
    const document = surface.ownerDocument;
    const contents = document.createRange();
    contents.selectNodeContents(surface);
    range = range.cloneRange();
    // Only an empty browser boundary outside this one message may be clipped.
    // Whitespace selected INSIDE the message is body content, not quote trim.
    if (range.compareBoundaryPoints(0, contents) < 0) {
      const before = range.cloneRange();
      before.setEnd(contents.startContainer, contents.startOffset);
      if (before.toString().trim()) return null;
      range.setStart(contents.startContainer, contents.startOffset);
    }
    if (range.compareBoundaryPoints(2, contents) > 0) {
      const after = range.cloneRange();
      after.setStart(contents.endContainer, contents.endOffset);
      if (after.toString().trim()) return null;
      range.setEnd(contents.endContainer, contents.endOffset);
    }
    if (!surface.contains(range.startContainer) || !surface.contains(range.endContainer)) return null;
    const selected = (node) => range.intersectsNode(node);
    const listTags = new Set(["OL", "UL"]);
    const partialItems = new Set();
    const ordinals = new WeakMap();
    function ordinal(item) {
      const list = item.parentElement;
      if (ordinals.has(item)) return ordinals.get(item);
      const items = [...list.children].filter((child) => child.tagName === "LI");
      const step = list.reversed ? -1 : 1;
      let value = list.hasAttribute("start") ? list.start : list.reversed ? items.length : 1;
      for (const sibling of items) {
        if (sibling.hasAttribute("value")) value = sibling.value;
        ordinals.set(sibling, value);
        value += step;
      }
      return ordinals.get(item);
    }
    function selectableElement(node) {
      const style = document.defaultView.getComputedStyle(node);
      return !node.hidden && style.display !== "none" && style.visibility !== "hidden" && style.userSelect !== "none";
    }

    function includesItemContent(item) {
      if (range.comparePoint(item, 0) === 0 && range.comparePoint(item, item.childNodes.length) === 0) return true;
      const { SHOW_ELEMENT, SHOW_TEXT, FILTER_ACCEPT, FILTER_REJECT, FILTER_SKIP } = document.defaultView.NodeFilter;
      const content = document.createTreeWalker(item, SHOW_ELEMENT | SHOW_TEXT, (node) => {
        if (node.nodeType === 3) return node.length ? FILTER_ACCEPT : FILTER_SKIP;
        if (listTags.has(node.tagName) || !selectableElement(node)) return FILTER_REJECT;
        return node.tagName === "BR" ? FILTER_ACCEPT : FILTER_SKIP;
      });
      let found = false;
      for (let node = content.nextNode(); node; node = content.nextNode()) {
        found = true;
        if (node.nodeType === 3) {
          if (range.comparePoint(node, 0) !== 0 || range.comparePoint(node, node.length) !== 0) return false;
        } else {
          const lineBreak = document.createRange();
          lineBreak.selectNode(node);
          if (range.comparePoint(lineBreak.startContainer, lineBreak.startOffset) !== 0
            || range.comparePoint(lineBreak.endContainer, lineBreak.endOffset) !== 0) return false;
        }
      }
      return found;
    }

    let needsProjection = false;
    function cloneSelected(node) {
      if (!selected(node)) return null;
      if (node.nodeType === 3) {
        const start = node === range.startContainer ? range.startOffset : 0;
        const end = node === range.endContainer ? range.endOffset : node.length;
        return end > start ? document.createTextNode(node.data.slice(start, end)) : null;
      }
      if (node.nodeType !== 1 || !selectableElement(node)) return null;
      const clone = node.cloneNode(false);
      for (const child of node.childNodes) {
        const part = cloneSelected(child);
        if (part) clone.append(part);
      }
      if (!clone.hasChildNodes() && node.tagName !== "BR") return null;
      if (node.dataset.ruleOriginal && clone.textContent === node.textContent) {
        clone.textContent = node.dataset.ruleOriginal;
        needsProjection = true;
      }
      if (node.tagName === "LI" && listTags.has(node.parentElement?.tagName)) {
        const numbered = node.parentElement.tagName === "OL";
        needsProjection ||= numbered;
        if (!includesItemContent(node)) partialItems.add(clone);
        else if (numbered) clone.setAttribute("value", String(ordinal(node)));
      }
      return clone;
    }
    const clone = cloneSelected(surface);
    if (!clone || !needsProjection) return null;
    const blocks = new Set(["P", "DIV", "BLOCKQUOTE", "PRE", "H1", "H2", "H3", "H4", "H5", "H6"]);
    const separator = (text) => ({ text, separator: true });
    function trimSeparators(parts) {
      while (parts[0]?.separator) parts.shift();
      while (parts.at(-1)?.separator) parts.pop();
      return parts;
    }
    function plain(node, depth = 0) {
      if (node.nodeType === 3) return [{ text: node.data }];
      if (node.tagName === "BR") return [{ text: "\n" }];
      const list = listTags.has(node.tagName);
      const parts = [...node.childNodes].flatMap((child) => plain(child, depth + (list ? 1 : 0)));
      if (node.tagName === "LI") {
        const content = trimSeparators(parts);
        if (partialItems.has(node)) return [...content, separator("\n")];
        const marker = node.parentElement.tagName === "OL" ? `${node.value}. ` : "- ";
        return [{ text: `${"  ".repeat(Math.max(0, depth - 1))}${marker}` },
          ...content, separator("\n")];
      }
      if (list) return [separator("\n"), ...parts];
      if (blocks.has(node.tagName)) return [separator("\n"), ...parts, separator("\n")];
      if (node.tagName === "TR") return [...parts, separator("\n")];
      if (node.tagName === "TD" || node.tagName === "TH") return [...parts, separator("\t")];
      return parts;
    }
    const text = trimSeparators(plain(clone)).map((part) => part.text).join("");
    // Keep list semantics only for whole items. Partial items are separate
    // blocks in the rich clipboard; nested lists are split before their parents.
    for (const list of new Set([...partialItems].map((item) => item.parentElement))) {
      let segment = null;
      for (const child of [...list.childNodes]) {
        if (partialItems.has(child)) {
          const fragment = document.createElement("div");
          fragment.append(...child.childNodes);
          list.before(fragment);
          segment = null;
        } else if (child.tagName === "LI") {
          if (!segment) {
            segment = list.cloneNode(false);
            if (list.tagName === "OL") segment.start = child.value;
            list.before(segment);
          }
          segment.append(child);
        } else if (segment) segment.append(child);
        else list.before(child);
      }
      list.remove();
    }
    return { text, html: clone.innerHTML };
  }

  globalThis.AgentHubMessageView = Object.freeze({
    claimKeyedChildrenOwner,
    captureMarkdownDetailsState,
    restoreMarkdownDetailsState,
    codeBlockCopyRequest,
    composerFollowUpMode,
    conversationSurfaceMessages,
    createDeferredDisclosureController,
    deferredUserMessagePreview,
    deferredQueueCounts,
    deferredQueueIsAutomaticallyWaiting,
    extractTechnicalTails,
    messageTechnicalContent,
    messageCopyRequest,
    messageSelectionClipboard,
    messageDisclosurePresentation,
    messageContentSignature,
    messageKey,
    markdownDetailsAt,
    markdownFenceStart,
    markdownFenceEnd,
    markdownLinkToken,
    markdownLinkLiteral,
    markdownResultLinks,
    markdownTableAt,
    technicalTailLine,
    messageOwnsDeferredQueue,
    messageTailPagination,
    messageTimestampLabel,
    isFinalResponsePhase,
    normalizedResponseAnnotationReferences,
    responseAnnotationCardControl,
    responseCitationControl,
    responseCitationSegments,
    responseCitationPresentations,
    messageTailWindow,
    inlineMarkdownTokens,
    normalizeSystemEventText,
    prependedMessageCount,
    reconcilePrependedKeyedChildren,
    resolvedMessageCount,
    reconcileKeyedChildren,
    standaloneInlineCode,
    syncTurnStatus,
    turnDurationLabel,
    withoutResponseCitationFallbacks,
  });
})();
