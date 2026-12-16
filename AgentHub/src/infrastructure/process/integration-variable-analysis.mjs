import * as espree from "espree";
import { analyze } from "eslint-scope";
import globals from "globals";

// No project config, plugins, imports or evaluated source. This environment
// union is intentionally advisory: it recognizes standard Node/browser/worker
// names without pretending to know a repository's custom runtime globals.
const standardGlobals = new Set(Object.keys({
  ...globals.es2025, ...globals.node, ...globals.browser, ...globals.worker,
}));

function parseVariableSource(file, source) {
  const parse = sourceType => espree.parse(source, { ecmaVersion: 2025, sourceType, range: true, loc: true });
  if (file.endsWith(".cjs")) return parse("commonjs");
  try {
    return parse("module");
  } catch (moduleError) {
    // A .js file can also use CommonJS syntax such as a top-level return.
    if (file.endsWith(".js")) {
      try {
        return parse("commonjs");
      } catch {
        // Keep the original diagnostic location when neither grammar accepts it.
      }
    }
    throw moduleError;
  }
}

function typeofIdentifiers(ast) {
  const identifiers = new WeakSet();
  const pending = [ast];
  while (pending.length) {
    const node = pending.pop();
    if (node.type === "UnaryExpression" && node.operator === "typeof" && node.argument.type === "Identifier") {
      identifiers.add(node.argument);
    }
    for (const key of espree.VisitorKeys[node.type] ?? []) {
      const value = node[key];
      if (Array.isArray(value)) {
        for (const child of value) if (child?.type) pending.push(child);
      } else if (value?.type) pending.push(value);
    }
  }
  return identifiers;
}

function fileReferences({ file, source }, issue, includeResolved = false) {
  let ast, scope;
  try {
    ast = parseVariableSource(file, source);
  } catch (error) {
    // Parser messages can contain source tokens. Emit only fixed codes/locations.
    issue("JS_PARSE_UNAVAILABLE", Number.isSafeInteger(error.lineNumber) ? error.lineNumber : null);
    return null;
  }
  try {
    const commonjs = ast.sourceType === "commonjs";
    scope = analyze(ast, {
      ecmaVersion: 2025, sourceType: commonjs ? "script" : "module", nodejsScope: commonjs,
      ignoreEval: true, childVisitorKeys: espree.VisitorKeys,
    });
  } catch {
    issue("JS_SCOPE_UNAVAILABLE");
    return null;
  }
  const featureDetections = typeofIdentifiers(ast);
  const unresolved = scope.globalScope.through.map(reference => reference.identifier)
    .filter(identifier => !standardGlobals.has(identifier.name) && !featureDetections.has(identifier));
  const resolved = includeResolved
    ? [...new Set(scope.scopes.flatMap(scope => scope.references.filter(reference => reference.resolved)
      .map(reference => reference.identifier)))]
    : [];
  return { unresolved, resolved };
}

function subtractPreviousOccurrences(previous, beforeSource, current, afterSource) {
  if (!previous.unresolved.length || !current.length) return current;
  const beforeLines = beforeSource.split(/\r\n|[\n\r\u2028\u2029]/u);
  const afterLines = afterSource.split(/\r\n|[\n\r\u2028\u2029]/u);
  const lineKey = (lines, id) => {
    const line = lines[id.loc.start.line - 1], trimmedStart = line.trimStart();
    return id.loc.start.column - (line.length - trimmedStart.length) + ":" + trimmedStart.trimEnd();
  };
  const remaining = new Map(), anchored = new Map();
  for (const id of previous.unresolved) {
    remaining.set(id.name, (remaining.get(id.name) ?? 0) + 1);
    if (!anchored.has(id.name)) anchored.set(id.name, new Map());
    const lines = anchored.get(id.name), key = lineKey(beforeLines, id);
    lines.set(key, (lines.get(key) ?? 0) + 1);
  }
  // Pair unchanged uses first, so a moved line does not consume a new location.
  const unmatched = current.filter(id => {
    const lines = anchored.get(id.name), key = lineKey(afterLines, id);
    const count = lines?.get(key) ?? 0;
    if (!count) return true;
    lines.set(key, count - 1);
    remaining.set(id.name, remaining.get(id.name) - 1);
    return false;
  });
  const formerlyResolved = new Map();
  for (const id of previous.resolved) {
    if (!remaining.get(id.name)) continue;
    const key = lineKey(beforeLines, id);
    formerlyResolved.set(key, (formerlyResolved.get(key) ?? 0) + 1);
  }
  // For edited lines, conservatively carry forward unmatched uses of that name.
  return unmatched.filter(id => {
    const count = remaining.get(id.name) ?? 0;
    if (!count) return true;
    const key = lineKey(afterLines, id), resolvedCount = formerlyResolved.get(key) ?? 0;
    if (resolvedCount) {
      // This unchanged occurrence lost a binding even if an old warning for
      // another occurrence with the same name disappeared in this file.
      formerlyResolved.set(key, resolvedCount - 1);
      return true;
    }
    remaining.set(id.name, count - 1);
    return false;
  });
}

export function analyzeVariableSources(files, { warningLimit = 32, issueLimit = 16, onProgress = null } = {}) {
  const warnings = [], issues = [];
  let warningCount = 0, issueCount = 0, checkedFiles = 0, processedFiles = 0;
  const snapshot = () => ({ checkedFiles, processedFiles, warningCount, warnings, issueCount, issues });
  const issue = (file, code, line = null, side) => {
    issueCount += 1;
    if (issues.length < issueLimit) issues.push({ file, code, line, ...(side ? { side } : {}) });
  };
  for (const input of files) {
    const { file, source, before } = input;
    try {
      const previous = before ? fileReferences(before, (code, line) => issue(before.file, code, line, "before"), true) : null;
      if (before && !previous) continue;
      const current = fileReferences(input, (code, line) => issue(file, code, line, "after"));
      if (!current) continue;
      checkedFiles += 1;
      const added = before ? subtractPreviousOccurrences(previous, before.source, current.unresolved, source) : current.unresolved;
      for (const identifier of added) {
        if (identifier.name.length > 160) {
          issue(file, "JS_IDENTIFIER_LIMIT", identifier.loc.start.line);
          continue;
        }
        warningCount += 1;
        if (warnings.length < warningLimit) warnings.push({
          code: "JS_UNDECLARED_VARIABLE", file, name: identifier.name,
          line: identifier.loc.start.line, column: identifier.loc.start.column + 1,
        });
      }
    } finally {
      processedFiles += 1;
      if (processedFiles % 16 === 0) onProgress?.(snapshot());
    }
  }
  return snapshot();
}
