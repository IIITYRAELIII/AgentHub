package app.agenthub.mobile;

import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.util.HexFormat;

/** Executes the production receipt and APK gates on a stock JDK. No mocked Android success. */
public final class UpdateInstallBehaviorTest {
    private static final String HASH = "a".repeat(64);
    private static int assertions;
    private static void check(boolean condition) {
        assertions++;
        if (!condition) throw new AssertionError("check " + assertions);
    }
    private static void refuses(Runnable action) {
        boolean refused = false;
        try { action.run(); } catch (RuntimeException expected) { refused = true; }
        check(refused);
    }
    private static UpdateInstallState commit() {
        UpdateInstallState state = UpdateInstallState.ready(20, 100, HASH);
        return state.begin(state.id, false).session(44).committing();
    }
    public static void main(String[] args) throws Exception {
        switch (args[0]) {
            case "permission": {
                UpdateInstallState original = UpdateInstallState.ready(20, 100, HASH);
                UpdateInstallState resumed = UpdateInstallState.decode(original.permission(original.id, false).encode());
                check(resumed.id.equals(original.id));
                check(resumed.stage == UpdateInstallState.Stage.PERMISSION);
                check(resumed.begin(resumed.id, false).stage == UpdateInstallState.Stage.WRITING);
                refuses(() -> original.begin(original.id, true));
                break;
            }
            case "stale-ui": {
                UpdateInstallState old = UpdateInstallState.ready(20, 100, HASH);
                UpdateInstallState current = UpdateInstallState.ready(21, 100, HASH);
                refuses(() -> current.permission(old.id, false));
                refuses(() -> current.begin(old.id, false));
                refuses(() -> current.begin(old.id, true));
                check(current.begin(current.id, false).stage == UpdateInstallState.Stage.WRITING);
                break;
            }
            case "binding": {
                UpdateInstallState state = commit();
                check(state.callback("foreign", 44, 0, 1, "OK") == state);
                check(state.callback(state.id, 45, 0, 1, "OK") == state);
                check(state.callback(state.id, 44, -2, 1, "OK") == state);
                check(state.callback(state.id, 44, 0, 1, "OK").stage == UpdateInstallState.Stage.SUCCESS);
                break;
            }
            case "terminal": {
                UpdateInstallState state = commit();
                UpdateInstallState failed = state.callback(state.id, 44, 3, -115, "INSTALL_FAILED_ABORTED");
                UpdateInstallState reopened = UpdateInstallState.decode(failed.encode());
                check(reopened.status == 3 && reopened.legacyStatus == -115 && reopened.terminal());
                check(reopened.callback(reopened.id, 44, -1, 0, "LATE") == reopened);
                check(reopened.callback(reopened.id, 44, 0, 1, "LATE") == reopened);
                refuses(() -> reopened.begin(reopened.id, false));
                UpdateInstallState explicit = reopened.begin(reopened.id, true);
                check(explicit.id.equals(state.id) && explicit.stage == UpdateInstallState.Stage.EXTERNAL);
                check(explicit.callback(state.id, 44, 3, -115, "LATE") == explicit);
                refuses(() -> explicit.begin(explicit.id, true));
                UpdateInstallState restored = reopened.artifactRestored();
                check(restored.id.equals(reopened.id) && restored.status == reopened.status && restored.terminal());
                check(restored.begin(restored.id, true).stage == UpdateInstallState.Stage.EXTERNAL);
                refuses(() -> explicit.artifactRestored());
                int first = UpdateInstallState.nextExternalRequest(4095);
                int second = UpdateInstallState.nextExternalRequest(first);
                check(!explicit.acceptsExternalResult(explicit.id, second, first));
                check(!explicit.acceptsExternalResult("foreign", second, second));
                check(explicit.acceptsExternalResult(explicit.id, second, second));
                check(explicit.localFailure("IO_EXCEPTION", true).acceptsExternalResult(explicit.id, second, second));
                refuses(() -> UpdateInstallState.nextExternalRequest(65535));
                refuses(() -> UpdateInstallState.nextExternalRequest(Integer.MAX_VALUE));
                break;
            }
            case "unknown": {
                UpdateInstallState current = commit();
                UpdateInstallState unknown = UpdateInstallState.decode(current.localFailure("IO_EXCEPTION", true).encode());
                check(unknown.stage == UpdateInstallState.Stage.UNKNOWN && unknown.busy());
                refuses(() -> unknown.begin(unknown.id, false));
                refuses(() -> unknown.begin(unknown.id, true));
                check(unknown.callback(current.id, 44, 0, 1, "OK").stage == UpdateInstallState.Stage.SUCCESS);
                UpdateInstallState preparing = UpdateInstallState.ready(20, 100, HASH);
                UpdateInstallState abandoned = preparing.begin(preparing.id, false).localFailure("IO_EXCEPTION", false);
                check(abandoned.stage == UpdateInstallState.Stage.FAILED);
                break;
            }
            case "user-action": {
                UpdateInstallState state = commit();
                UpdateInstallState pending = UpdateInstallState.decode(state.callback(state.id, 44, -1, 0, "IGNORED").encode());
                check(pending.stage == UpdateInstallState.Stage.USER_ACTION && pending.busy());
                check(pending.confirmationOpened().code.equals("USER_ACTION_OPENED"));
                refuses(() -> pending.begin(pending.id, true));
                check(pending.callback(state.id, 44, 3, -115, "INSTALL_FAILED_ABORTED").stage == UpdateInstallState.Stage.FAILED);
                break;
            }
            case "installed": {
                UpdateInstallState state = commit().localFailure("IO_EXCEPTION", true);
                check(state.installed(19) == state);
                check(state.installed(20).stage == UpdateInstallState.Stage.SUCCESS);
                check(state.installed(21).id.equals(state.id));
                refuses(() -> UpdateInstallState.decode("unknown-schema|token=private"));
                refuses(() -> UpdateInstallState.decode(state.encode().replace("IO_EXCEPTION", "https://secret.invalid")));
                String diagnostic = state.diagnostic(36);
                check(diagnostic.length() < 300 && !diagnostic.contains(HASH));
                check(!diagnostic.contains("/cache/") && !diagnostic.contains("http"));
                break;
            }
            case "identity": {
                byte[][] key = {new byte[]{1, 2, 3}};
                UpdateArtifact.verifyIdentity("app.agenthub.mobile", "app.agenthub.mobile", 19, 20, 20, key, key);
                refuses(() -> UpdateArtifact.verifyIdentity("app.agenthub.mobile", "foreign.app", 19, 20, 20, key, key));
                refuses(() -> UpdateArtifact.verifyIdentity("app.agenthub.mobile", "app.agenthub.mobile", 20, 20, 20, key, key));
                refuses(() -> UpdateArtifact.verifyIdentity("app.agenthub.mobile", "app.agenthub.mobile", 19, 21, 20, key, key));
                refuses(() -> UpdateArtifact.verifyIdentity("app.agenthub.mobile", "app.agenthub.mobile", 19, 20, 20, key, new byte[][]{new byte[]{9}}));
                refuses(() -> UpdateArtifact.verifyIdentity("app.agenthub.mobile", "app.agenthub.mobile", 19, 20, 20, key, null));
                refuses(() -> UpdateArtifact.verifyIdentity("app.agenthub.mobile", "app.agenthub.mobile", 19, 20, 20,
                    new byte[][]{new byte[]{1},new byte[]{1}}, new byte[][]{new byte[]{1},new byte[]{2}}));
                break;
            }
            case "bytes": {
                Path path = Files.createTempFile("agent-hub-update-test-", ".apk");
                try {
                    byte[] bytes = {1, 2, 3, 4};
                    Files.write(path, bytes);
                    String hash = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes));
                    UpdateArtifact.verifyBytes(path.toFile(), 4, hash);
                    boolean bad = false;
                    try { UpdateArtifact.verifyBytes(path.toFile(), 5, hash); } catch (Exception expected) { bad = true; }
                    check(bad);
                    Files.write(path, new byte[]{1, 2, 3, 5});
                    bad = false;
                    try { UpdateArtifact.verifyBytes(path.toFile(), 4, hash); } catch (Exception expected) { bad = true; }
                    check(bad);
                } finally { Files.deleteIfExists(path); }
                break;
            }
            default: throw new IllegalArgumentException(args[0]);
        }
        System.out.println(args[0] + ": PASS assertions=" + assertions);
    }
}
