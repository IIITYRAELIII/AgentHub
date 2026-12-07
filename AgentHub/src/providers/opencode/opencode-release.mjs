// Keep older supported binaries for explicit paths and rollback. A release
// selects its managed version here together with that version's checksums.
const releases = {
  "2.4.5": Object.freeze({
    version: "2.4.5",
    archiveBytes: 134846213,
    archiveSha256: "81c16317fe4edc8cdc550219b059cf57baa585bbf63c0233700add9eefe04c20",
    executableSha256: "860f7170dc786f96d56538b6983da4fd1c5b52bece8e2ecc302a5fd94760d3c6",
  }),
};

// Ship the incoming-manager handoff with the existing 2.4.5 pin first.
// A preceding Hub's stopped handoff still runs its own installer.
export const OPEN_CODE_MANAGED_RELEASE = releases["2.4.5"];
export const OPEN_CODE_V2_VERSION = OPEN_CODE_MANAGED_RELEASE.version;
export const OPEN_CODE_EXECUTABLE_NAME = "opencode.exe";

export function openCodeV2ReleaseForDigest(digest) {
  return Object.values(releases).find(release => release.executableSha256 === digest);
}

export function managedOpenCodeExecutable(release = OPEN_CODE_MANAGED_RELEASE) {
  return `toolchains/opencode/${release.version}/${OPEN_CODE_EXECUTABLE_NAME}`;
}

export function usesManagedOpenCode(settings) {
  // The relative install path written by the Hub's original install button
  // already identifies a managed installation, including on an older pin.
  return settings?.enabled === true && typeof settings.executable === "string"
    && /^toolchains[\\/]opencode[\\/]\d+\.\d+\.\d+[\\/]opencode\.exe$/iu.test(settings.executable);
}
