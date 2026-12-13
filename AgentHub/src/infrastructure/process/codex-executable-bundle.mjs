import { createHash } from "node:crypto";
import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { acquireCodexExecutableCustody, validBundleMemberName } from "./codex-executable-custody.mjs";

export const CODEX_REQUIRED_HELPER_MISSING = "required-helper-missing";
const signatureStatuses = "Valid|UnknownError|NotSigned|HashMismatch|NotTrusted|NotSupportedFileFormat|Incompatible|unknown";
const memberPattern = "[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)*";
const versionPattern = "[0-9]+\\.[0-9]+\\.[0-9]+(?:[-+][A-Za-z0-9.+-]+)?";
const signatureMessage = new RegExp(
  `^Codex bundle member signature is not trusted \\(member=(?:${memberPattern}|<unavailable>), status=(?:${signatureStatuses}), reason=(?:signature-invalid|publisher-not-openai), version=(?:${versionPattern}|unknown)\\)$`, "u",
);

// Existing state and installer receipts can still carry helper signature diagnostics.
export function isCodexBundleSignatureRejectionMessage(message) {
  return typeof message === "string" && message.length <= 380 && signatureMessage.test(message);
}

export function codexBundleDigest(files, codeModeHost) {
  return createHash("sha256").update(JSON.stringify({ files, codeModeHost })).digest("hex").toUpperCase();
}

export function validCodexBundle(bundle) {
  return bundle?.schemaVersion === 1 && typeof bundle.root === "string" && path.isAbsolute(bundle.root)
    && typeof bundle.installRoot === "string" && path.isAbsolute(bundle.installRoot)
    && typeof bundle.codeModeHost === "boolean" && Array.isArray(bundle.files) && bundle.files.length > 0
    && bundle.files.every(file => validBundleMemberName(file?.name) && /^[A-F0-9]{64}$/u.test(file?.sha256 ?? "")
      && (file.publisher === undefined || typeof file.publisher === "string"))
    && new Set(bundle.files.map(file => file.name.toLowerCase())).size === bundle.files.length
    && bundle.digest === codexBundleDigest(bundle.files, bundle.codeModeHost);
}

function sameBundleFiles(left, right) {
  return left.length === right.length && left.every((file, index) =>
    file.name === right[index].name && file.sha256 === right[index].sha256);
}

export function sameCodexBundleIdentity(left, right) {
  if (!left || !right) return !left && !right;
  // Verify the old serialized digest before ignoring its publisher metadata.
  return validCodexBundle(left) && validCodexBundle(right)
    && left.codeModeHost === right.codeModeHost && sameBundleFiles(left.files, right.files);
}

export async function inspectCodexExecutableBundle(candidate, {
  hashFile, readFeatures, executableArgs = [], expectedBundle,
  installRoot = path.dirname(path.dirname(candidate.path)),
  beforeFeatures = async () => {},
  acquireInspectionCustody = acquireCodexExecutableCustody,
  retainCustody,
  measure = (_phase, work) => work(),
  verifiedMainSha256,
} = {}) {
  const executableDirectory = path.dirname(candidate.path);
  const root = candidate.source === "standalone" ? path.dirname(executableDirectory) : executableDirectory;
  const members = [], files = [];
  const mainName = path.relative(root, candidate.path).split(path.sep).join("/");
  const helperName = path.posix.join(path.posix.dirname(mainName), "codex-code-mode-host.exe");
  if (expectedBundle && !validCodexBundle(expectedBundle)) throw new Error("Recorded Codex bundle identity is invalid");
  const recordedFiles = expectedBundle && verifiedMainSha256 === undefined
    ? new Map(expectedBundle.files.map(file => [file.name, file.sha256])) : null;
  if (recordedFiles && recordedFiles.get(mainName) !== candidate.sha256) {
    throw new Error("Recorded Codex executable SHA-256 does not match the bundle");
  }
  const walk = async directory => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name), info = await lstat(file);
      if (info.isSymbolicLink()) throw new Error("Codex bundle contains a reparse member");
      if (info.isDirectory()) { await walk(file); continue; }
      if (!info.isFile() || await realpath(file) !== file) throw new Error("Codex bundle member canonical path changed");
      const name = path.relative(root, file).split(path.sep).join("/");
      members.push({ file, name });
    }
  };
  await measure("bundleInventoryMs", async () => {
    await measure("bundleMetadataMs", () => walk(root));
    await measure("bundleHashMs", async () => {
      for (const { file, name } of members) {
        const isMain = file === candidate.path;
        // Recorded verification just hashed this path. Native custody below
        // still hashes the newly opened handles before anything may execute.
        const sha256 = recordedFiles ? recordedFiles.get(name)
          : isMain && verifiedMainSha256 !== undefined ? verifiedMainSha256 : await hashFile(file);
        if (isMain && sha256 !== candidate.sha256) throw new Error("Codex executable changed during bundle verification");
        files.push({ name, sha256, ...(isMain && candidate.publisher ? { publisher: candidate.publisher } : {}) });
      }
    });
  });
  files.sort((left, right) => left.name.localeCompare(right.name, "en"));
  const recordedMainName = recordedFiles !== null || verifiedMainSha256 !== undefined ? mainName : undefined;
  if ((recordedMainName && !files.some(file => file.name === recordedMainName))
      || (expectedBundle && !sameBundleFiles(files, expectedBundle.files))) {
    // Preserve the main mismatch outcome even when another bundle member disappeared.
    if (recordedFiles && await measure("recordedMainHashMs", () => hashFile(candidate.path, { measure })) !== candidate.sha256) {
      throw new Error("Recorded Codex executable SHA-256 changed");
    }
    throw Object.assign(new Error("Recorded Codex bundle identity changed"), { code: "CODEX_BUNDLE_UNAVAILABLE" });
  }
  // Probe the executable only while the complete verified bundle is held.
  const custodyFiles = recordedMainName
    ? [files.find(file => file.name === recordedMainName), ...files.filter(file => file.name !== recordedMainName)]
    : files;
  const custody = await measure("inspectionCustodyMs", () => acquireInspectionCustody({
    installRoot, root, files: custodyFiles, ...(recordedMainName ? { recordedMainName } : {}),
  }));
  let retained = false;
  try {
    custody.assertAlive();
    await beforeFeatures();
    custody.assertAlive();
    const features = await measure("featureProbeMs", () => readFeatures(candidate.path, { executableArgs }));
    custody.assertAlive();
    const codeModeHost = features.codeModeHost === true;
    if (codeModeHost && !files.some(file => file.name.toLowerCase() === helperName)) {
      throw Object.assign(new Error("Required Codex code-mode host is missing from the selected bundle"), {
        code: "CODEX_BUNDLE_UNAVAILABLE", reason: CODEX_REQUIRED_HELPER_MISSING,
      });
    }
    const bundle = { schemaVersion: 1, installRoot, root, files, codeModeHost, digest: codexBundleDigest(files, codeModeHost) };
    if (retainCustody) {
      retainCustody(custody);
      retained = true;
    }
    return bundle;
  } finally {
    if (!retained) await measure("inspectionReleaseMs", () => custody.release());
  }
}
