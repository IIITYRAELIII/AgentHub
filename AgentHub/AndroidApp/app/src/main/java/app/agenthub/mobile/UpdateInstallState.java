package app.agenthub.mobile;

import java.util.UUID;

/** The one current install receipt. No Android objects, URLs, messages or credentials. */
final class UpdateInstallState {
    enum Stage { READY, PERMISSION, WRITING, COMMITTING, USER_ACTION, FAILED, SUCCESS, UNKNOWN, EXTERNAL }
    final String id;
    final int version;
    final long bytes;
    final String sha256;
    final Stage stage;
    final int session;
    final int status;
    final int legacyStatus;
    final String code;
    final boolean external;

    private UpdateInstallState(String id, int version, long bytes, String hash, Stage stage,
        int session, int status, int legacy, String code, boolean external) {
        UUID.fromString(id);
        if (version < 1 || bytes < 1 || bytes > 100L * 1024 * 1024 || !hash.matches("[a-f0-9]{64}")
            || session < -1 || !code.matches("[A-Z0-9_]{1,48}")) throw new IllegalArgumentException("Invalid install receipt");
        this.id = id; this.version = version; this.bytes = bytes; this.sha256 = hash;
        this.stage = stage; this.session = session; this.status = status; this.legacyStatus = legacy;
        this.code = code; this.external = external;
    }

    static UpdateInstallState ready(int version, long bytes, String hash) {
        return new UpdateInstallState(UUID.randomUUID().toString(), version, bytes, hash,
            Stage.READY, -1, Integer.MIN_VALUE, Integer.MIN_VALUE, "VERIFIED", false);
    }

    boolean terminal() { return stage == Stage.SUCCESS || stage == Stage.FAILED; }
    boolean busy() { return !terminal() && stage != Stage.READY && stage != Stage.PERMISSION; }

    UpdateInstallState permission(String expectedId, boolean external) {
        if (!id.equals(expectedId)) throw new IllegalStateException("Stale update action");
        if (stage == Stage.PERMISSION) {
            if (this.external != external) throw new IllegalStateException("Permission continuation mode changed");
            return this;
        }
        if (!((stage == Stage.READY && !external) || (stage == Stage.FAILED && external)))
            throw new IllegalStateException("Install already dispatched");
        return copy(Stage.PERMISSION, session, status, legacyStatus, "SOURCE_PERMISSION", external);
    }

    UpdateInstallState begin(String expectedId, boolean external) {
        if (!id.equals(expectedId)) throw new IllegalStateException("Stale update action");
        if (stage == Stage.PERMISSION && this.external != external)
            throw new IllegalStateException("Permission continuation mode changed");
        if (!(stage == Stage.READY || stage == Stage.PERMISSION || (stage == Stage.FAILED && external)))
            throw new IllegalStateException("Install already dispatched");
        if (external && !(stage == Stage.FAILED || (stage == Stage.PERMISSION && this.external)))
            throw new IllegalStateException("External installer requires an explicit terminal-failure choice");
        return copy(external ? Stage.EXTERNAL : Stage.WRITING, -1, status, legacyStatus,
            external ? "EXTERNAL_DISPATCH" : "SESSION_WRITE", external);
    }

    UpdateInstallState session(int value) {
        if (stage != Stage.WRITING || value < 0) throw new IllegalStateException("Unexpected session");
        return copy(stage, value, status, legacyStatus, code, false);
    }

    UpdateInstallState committing() {
        if (stage != Stage.WRITING || session < 0) throw new IllegalStateException("No prepared session");
        return copy(Stage.COMMITTING, session, status, legacyStatus, "COMMIT_REQUESTED", false);
    }

    UpdateInstallState callback(String operation, int sessionId, int result, int legacy, String reason) {
        if (!id.equals(operation) || session != sessionId || terminal() || external
            || !(stage == Stage.COMMITTING || stage == Stage.USER_ACTION || stage == Stage.UNKNOWN)) return this;
        if (result == -1) return copy(Stage.USER_ACTION, session, result, legacy, "USER_ACTION_REQUIRED", false);
        if (result < 0) return this;
        return copy(result == 0 ? Stage.SUCCESS : Stage.FAILED, session, result, legacy, reason, false);
    }

    UpdateInstallState localFailure(String reason, boolean commitMayHaveRun) {
        if (terminal()) return this;
        return copy(commitMayHaveRun ? Stage.UNKNOWN : Stage.FAILED, session, status, legacyStatus, reason, external);
    }

    UpdateInstallState confirmationOpened() {
        if (stage != Stage.USER_ACTION) throw new IllegalStateException("No confirmation");
        return copy(stage, session, status, legacyStatus, "USER_ACTION_OPENED", false);
    }

    /** Requires the execution token's positive never-started callback, never session-absence inference. */
    UpdateInstallState cancelledBeforeStart(UpdateInstallState admitted) {
        if (admitted == null || admitted.session != -1
            || !(admitted.stage == Stage.WRITING || admitted.stage == Stage.EXTERNAL)
            || !encode().equals(admitted.encode())) return this;
        return localFailure("CANCELLED_BEFORE_START", false);
    }

    UpdateInstallState artifactRestored() {
        if (stage != Stage.FAILED) throw new IllegalStateException("Install still active");
        return copy(stage, session, status, legacyStatus, "APK_RESTORED", external);
    }

    static int nextExternalRequest(int previous) {
        if (previous < 4095 || previous >= 65535) throw new IllegalStateException("External request counter exhausted");
        return previous + 1;
    }

    boolean acceptsExternalResult(String operation, int expectedRequest, int actualRequest) {
        return (stage == Stage.EXTERNAL || (stage == Stage.UNKNOWN && external))
            && id.equals(operation) && expectedRequest >= 4096 && expectedRequest <= 65535 && expectedRequest == actualRequest;
    }

    UpdateInstallState installed(int installedVersion) {
        // Only our own package's actual installed version establishes success after process replacement.
        return stage != Stage.SUCCESS && installedVersion >= version
            ? copy(Stage.SUCCESS, session, 0, legacyStatus, "INSTALLED_VERSION", external) : this;
    }

    String diagnostic(int sdk) {
        return "update=" + id + " sdk=" + sdk + " version=" + version + " stage=" + stage
            + " session=" + session + " status=" + status + " legacy=" + legacyStatus + " code=" + code;
    }

    String encode() {
        return String.join("|", "1", id, Integer.toString(version), Long.toString(bytes), sha256,
            stage.name(), Integer.toString(session), Integer.toString(status), Integer.toString(legacyStatus), code,
            external ? "1" : "0");
    }

    static UpdateInstallState decode(String value) {
        String[] p = value.split("\\|", -1);
        if (value.length() > 1024 || p.length != 11 || !p[0].equals("1") || !(p[10].equals("0") || p[10].equals("1")))
            throw new IllegalArgumentException("Unknown install receipt");
        return new UpdateInstallState(p[1], Integer.parseInt(p[2]), Long.parseLong(p[3]), p[4],
            Stage.valueOf(p[5]), Integer.parseInt(p[6]), Integer.parseInt(p[7]), Integer.parseInt(p[8]), p[9], p[10].equals("1"));
    }

    private UpdateInstallState copy(Stage stage, int session, int status, int legacy, String code, boolean external) {
        return new UpdateInstallState(id, version, bytes, sha256, stage, session, status, legacy, code, external);
    }
}
