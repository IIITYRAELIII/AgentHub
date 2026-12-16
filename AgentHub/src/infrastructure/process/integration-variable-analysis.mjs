import * as espree from "espree";
import { analyze } from "eslint-scope";
import globals from "globals";

// No project config, plugins, imports or evaluated source. This environment
// union is intentionally advisory: it recognizes standard Node/browser/worker
// names without pretending to know a repository's custom runtime globals.
const standardGlobals = new Set(Object.keys({
  ...globals.es2025, ...globals.node, ...globals.browser, ...globals.worker,
}));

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

export function analyzeVariableSources(files, { warningLimit = 32, issueLimit = 16, onProgress = null } = {}) {
  const warnings = [], issues = [];
  let warningCount = 0, issueCount = 0, checkedFiles = 0, processedFiles = 0;
  const snapshot = () => ({ checkedFiles, processedFiles, warningCount, warnings, issueCount, issues });
  const issue = (file, code, line = null) => {
    issueCount += 1;
    if (issues.length < issueLimit) issues.push({ file, code, line });
  };
  for (const { file, source } of files) {
    try {
      let ast, scope;
      const commonjs = file.endsWith(".cjs");
      try {
        ast = espree.parse(source, {
          ecmaVersion: 2025, sourceType: commonjs ? "commonjs" : "module", range: true, loc: true,
        });
      } catch (error) {
        // Parser messages can contain source tokens. Only fixed codes/locations
        // cross the diagnostic boundary.
        issue(file, "JS_PARSE_UNAVAILABLE", Number.isSafeInteger(error.lineNumber) ? error.lineNumber : null);
        continue;
      }
      try {
        scope = analyze(ast, {
          ecmaVersion: 2025, sourceType: commonjs ? "script" : "module", nodejsScope: commonjs,
          ignoreEval: true, childVisitorKeys: espree.VisitorKeys,
        });
      } catch {
        issue(file, "JS_SCOPE_UNAVAILABLE");
        continue;
      }
      checkedFiles += 1;
      const featureDetections = typeofIdentifiers(ast);
      for (const reference of scope.globalScope.through) {
        const identifier = reference.identifier;
        if (standardGlobals.has(identifier.name) || featureDetections.has(identifier)) continue;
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
