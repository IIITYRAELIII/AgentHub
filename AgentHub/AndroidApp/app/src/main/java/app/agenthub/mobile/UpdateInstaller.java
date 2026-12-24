package app.agenthub.mobile;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ClipData;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageInstaller;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import android.service.notification.StatusBarNotification;
import android.util.Log;
import android.widget.Toast;

import java.io.File;
import java.io.FileInputStream;
import java.io.OutputStream;
import java.lang.ref.WeakReference;
import java.util.Arrays;

/** Android adapter for the single durable receipt. All mutations share this monitor. */
final class UpdateInstaller {
    static final int SOURCE_PERMISSION = 1201;
    private static final int NOTIFICATION_PERMISSION = 1205;
    private static final String PREFS = "agent-hub-update";
    private static final String KEY = "current";
    private static final String CHANNEL = "agent-hub-update";
    private static final int NOTICE = 236;
    private static WeakReference<MainActivity> foreground = new WeakReference<>(null);
    private static PendingIntent confirmation;
    private static String confirmationId = "";

    static synchronized UpdateInstallState read(Context context) {
        String value = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY, "");
        if (value.isEmpty()) return null;
        // A malformed/unknown receipt must not silently authorize a second installer.
        return UpdateInstallState.decode(value);
    }

    private static void save(Context context, UpdateInstallState state) {
        android.content.SharedPreferences.Editor editor = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .edit().putString(KEY, state.encode());
        if (state.stage == UpdateInstallState.Stage.EXTERNAL) editor.remove("external-request").remove("external-operation");
        if (!editor.commit())
            throw new IllegalStateException("INSTALL_RECEIPT_WRITE");
        Log.i("AgentHubUpdate", state.diagnostic(Build.VERSION.SDK_INT));
    }

    static synchronized boolean blocksCheck(Context context) {
        UpdateInstallState state = read(context);
        return state != null && (state.busy() || state.stage == UpdateInstallState.Stage.PERMISSION);
    }

    static synchronized boolean needsVersion(Context context, int version) {
        UpdateInstallState state = read(context);
        return state == null || (!blocksCheck(context) && version > state.version);
    }

    static synchronized void prepare(Context context, File apk, int version, long bytes, String hash) throws Exception {
        if (!needsVersion(context, version)) return;
        UpdateInstallState state = UpdateInstallState.ready(version, bytes, hash);
        verify(context, apk, state);
        save(context, state);
    }

    static synchronized void onActivityResume(MainActivity activity) {
        foreground = new WeakReference<>(activity);
        resume(activity, true);
    }

    static synchronized void resume(MainActivity activity) {
        resume(activity, false);
    }

    private static void resume(MainActivity activity, boolean continuePermission) {
        if (foreground.get() != activity || activity.isFinishing() || activity.isDestroyed()) return;
        try {
            UpdateInstallState state = read(activity);
            if (state == null) return;
            UpdateInstallState installed = state.installed(BuildConfig.VERSION_CODE);
            if (installed != state) { save(activity, installed); clearConfirmation(activity); return; }
            if (continuePermission && state.stage == UpdateInstallState.Stage.PERMISSION
                && activity.getPackageManager().canRequestPackageInstalls()) {
                enqueue(activity, state.begin(state.id, state.external));
            } else {
                activity.showUpdateState(state);
            }
        } catch (Exception error) {
            diagnostic("RECEIPT_UNREADABLE");
            Toast.makeText(activity, "Состояние обновления недоступно. Новая установка не запущена.", Toast.LENGTH_LONG).show();
        }
    }

    static synchronized void pause(MainActivity activity) {
        if (foreground.get() == activity) foreground.clear();
    }

    static synchronized void request(MainActivity activity, String expectedId, boolean external) {
        if (foreground.get() != activity || activity.isFinishing() || activity.isDestroyed()) return;
        try {
            UpdateInstallState state = require(activity, expectedId);
            if (!activity.getPackageManager().canRequestPackageInstalls()) {
                save(activity, state.permission(expectedId, external));
                activity.startActivityForResult(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:" + BuildConfig.APPLICATION_ID)), SOURCE_PERMISSION);
                return;
            }
            enqueue(activity, state.begin(expectedId, external));
        } catch (Exception error) {
            diagnostic("INSTALL_NOT_STARTED");
            Toast.makeText(activity, "Не удалось начать обновление. Повторная установка не запущена.", Toast.LENGTH_LONG).show();
        }
    }

    private static void enqueue(MainActivity activity, UpdateInstallState admitted) {
        // Persist admission before asynchronous verification, session creation or external dispatch.
        save(activity, admitted);
        Context context = activity.getApplicationContext();
        UpdateInstallWork work = new UpdateInstallWork(() -> dispatch(activity, admitted),
            () -> neverStarted(context, admitted));
        try {
            if (!admitted.external && Build.VERSION.SDK_INT >= 33
                && activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                // Optional presentation cannot strand admitted work or authorize installation.
                activity.requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, NOTIFICATION_PERMISSION);
            }
        } catch (Exception error) { diagnostic("NOTIFICATION_PERMISSION_UNAVAILABLE"); }
        try { activity.runUpdateWorker(work); }
        catch (java.util.concurrent.RejectedExecutionException error) {
            work.cancelBeforeStart();
        }
    }

    static synchronized void sourcePermissionResult(MainActivity activity) {
        // Android can deliver the result before onResume. The durable PERMISSION
        // receipt then remains the continuation, even across Activity recreation.
        resume(activity, true);
    }

    private static synchronized void neverStarted(Context context, UpdateInstallState admitted) {
        try {
            UpdateInstallState current = require(context, admitted.id);
            UpdateInstallState cancelled = current.cancelledBeforeStart(admitted);
            if (cancelled != current) {
                save(context, cancelled);
                changed(context);
            }
        } catch (Exception error) { diagnostic("NEVER_STARTED_RECEIPT_UNAVAILABLE"); }
    }

    static synchronized void artifactRestored(Context context, UpdateInstallState expected) {
        UpdateInstallState current = require(context, expected.id);
        if (current.stage == UpdateInstallState.Stage.FAILED) save(context, current.artifactRestored());
        // No new dispatch or replacement of an install already admitted while bytes were fetched.
    }

    private static void dispatch(MainActivity activity, UpdateInstallState admitted) {
        Context context = activity.getApplicationContext();
        boolean commitMayHaveRun = false;
        int sessionId = -1;
        try {
            File apk = file(context, admitted);
            verify(context, apk, admitted);
            if (admitted.external) {
                activity.runOnUiThread(() -> openExternal(activity, admitted, apk));
                return;
            }
            PackageInstaller installer = context.getPackageManager().getPackageInstaller();
            PackageInstaller.SessionParams params = new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
            params.setAppPackageName(BuildConfig.APPLICATION_ID);
            params.setSize(admitted.bytes);
            if (Build.VERSION.SDK_INT >= 31) params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED);
            synchronized (UpdateInstaller.class) {
                UpdateInstallState current = require(context, admitted.id);
                sessionId = installer.createSession(params);
                save(context, current.session(sessionId));
            }
            try (PackageInstaller.Session session = installer.openSession(sessionId)) {
                try (FileInputStream input = new FileInputStream(apk);
                     OutputStream output = session.openWrite("base.apk", 0, admitted.bytes)) {
                    byte[] buffer = new byte[32768];
                    for (int count; (count = input.read(buffer)) != -1;) output.write(buffer, 0, count);
                    session.fsync(output);
                }
                // Recheck bytes/identity after copying, immediately before sealing the session.
                verify(context, apk, admitted);
                Intent callback = new Intent(context, UpdateInstallReceiver.class)
                    .setAction(UpdateInstallReceiver.ACTION_INSTALL_STATUS)
                    .setData(Uri.parse("agenthub-update:" + admitted.id))
                    .putExtra("operation_id", admitted.id);
                int flags = PendingIntent.FLAG_UPDATE_CURRENT;
                if (Build.VERSION.SDK_INT >= 31) flags |= PendingIntent.FLAG_MUTABLE;
                PendingIntent result = PendingIntent.getBroadcast(context, sessionId, callback, flags);
                synchronized (UpdateInstaller.class) {
                    save(context, require(context, admitted.id).committing());
                    commitMayHaveRun = true;
                    session.commit(result.getIntentSender());
                }
            }
        } catch (Exception error) {
            if (!commitMayHaveRun && sessionId >= 0) {
                try { context.getPackageManager().getPackageInstaller().abandonSession(sessionId); }
                catch (Exception abandonError) { commitMayHaveRun = true; }
            }
            synchronized (UpdateInstaller.class) {
                try {
                    UpdateInstallState current = require(context, admitted.id);
                    save(context, current.localFailure(reason(error), commitMayHaveRun));
                    changed(context);
                } catch (Exception persistenceError) { diagnostic("INSTALL_RECEIPT_WRITE"); }
            }
            // Never launch another installer from a catch: commit may already have taken effect.
        }
    }

    private static synchronized void openExternal(MainActivity activity, UpdateInstallState admitted, File apk) {
        boolean launchMayHaveRun = false;
        try {
            UpdateInstallState current = require(activity, admitted.id);
            if (current.stage != UpdateInstallState.Stage.EXTERNAL) return;
            if (activity.isFinishing() || activity.isDestroyed() || foreground.get() != activity)
                throw new IllegalStateException("ACTIVITY_NOT_VISIBLE");
            // Hash/package/signer checks have just run on the worker; only this private canonical file is granted.
            Uri uri = VerifiedUpdateFileProvider.uriFor(activity, apk);
            // Explicit compatibility route after a terminal session refusal, never an automatic fallback.
            Intent install = new Intent(Intent.ACTION_INSTALL_PACKAGE).setDataAndType(uri, "application/vnd.android.package-archive")
                .putExtra(Intent.EXTRA_RETURN_RESULT, true).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            install.setClipData(ClipData.newRawUri("Agent Hub update", uri));
            android.content.SharedPreferences prefs = activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
            int request = UpdateInstallState.nextExternalRequest(prefs.getInt("external-sequence", 4095));
            if (!prefs.edit().putInt("external-sequence", request).putInt("external-request", request)
                .putString("external-operation", current.id).commit()) throw new IllegalStateException("INSTALL_RECEIPT_WRITE");
            Log.i("AgentHubUpdate", "update=" + current.id + " externalRequest=" + request + " stage=EXTERNAL_DISPATCH");
            launchMayHaveRun = true;
            activity.startActivityForResult(install, request);
        } catch (Exception error) {
            try {
                UpdateInstallState current = require(activity, admitted.id);
                if (current.stage != UpdateInstallState.Stage.EXTERNAL) return;
                // Until the platform call, we can prove no install was handed off.
                save(activity, current.localFailure(reason(error), launchMayHaveRun));
                changed(activity);
            } catch (Exception persistenceError) { diagnostic("EXTERNAL_RECEIPT_UNAVAILABLE"); }
        }
    }

    static synchronized void externalResult(MainActivity activity, int request, int result) {
        try {
            UpdateInstallState state = read(activity);
            android.content.SharedPreferences prefs = activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
            if (state == null || !state.acceptsExternalResult(prefs.getString("external-operation", ""),
                prefs.getInt("external-request", -1), request)) return;
            Log.i("AgentHubUpdate", "update=" + state.id + " externalRequest=" + request + " result=" + result + " stage=EXTERNAL_RESULT");
            PackageInfo installed = activity.getPackageManager().getPackageInfo(BuildConfig.APPLICATION_ID, 0);
            long version = Build.VERSION.SDK_INT >= 28 ? installed.getLongVersionCode() : installed.versionCode;
            if (version >= state.version) save(activity, state.installed(state.version));
            else save(activity, state.localFailure(result == Activity.RESULT_FIRST_USER
                ? "EXTERNAL_INSTALL_FAILED" : "EXTERNAL_RESULT_UNKNOWN", result != Activity.RESULT_FIRST_USER));
            changed(activity);
        } catch (Exception error) { diagnostic("EXTERNAL_RESULT_UNKNOWN"); }
    }

    static synchronized void callback(Context context, Intent intent) {
        if (!UpdateInstallReceiver.ACTION_INSTALL_STATUS.equals(intent.getAction()) || intent.getData() == null) return;
        UpdateInstallState old = read(context);
        if (old == null || !intent.getData().toString().equals("agenthub-update:" + old.id)
            || !old.id.equals(intent.getStringExtra("operation_id")) || !intent.hasExtra(PackageInstaller.EXTRA_STATUS)) return;
        int status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, Integer.MIN_VALUE);
        int session = intent.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, -1);
        // LEGACY_STATUS is a platform result extra, not a public SDK constant. Capture its numeric value only.
        int legacy = intent.getIntExtra("android.content.pm.extra.LEGACY_STATUS", Integer.MIN_VALUE);
        UpdateInstallState next = old.callback(old.id, session, status, legacy,
            resultCode(intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE)));
        if (next == old) return;
        if (status == PackageInstaller.STATUS_PENDING_USER_ACTION && old.stage == UpdateInstallState.Stage.USER_ACTION) return;
        save(context, next);
        if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            Intent action = Build.VERSION.SDK_INT >= 33 ? intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent.class)
                : intent.getParcelableExtra(Intent.EXTRA_INTENT);
            if (action != null) {
                confirmation = PendingIntent.getActivity(context, session, action,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
                confirmationId = next.id;
                try { notifyConfirmation(context); }
                catch (Exception error) { diagnostic("NOTIFICATION_UNAVAILABLE"); }
            } else diagnostic("CONFIRMATION_MISSING");
        } else clearConfirmation(context);
        changed(context);
    }

    static synchronized void openConfirmation(MainActivity activity, String expectedId) {
        try {
            UpdateInstallState state = require(activity, expectedId);
            if (state.stage != UpdateInstallState.Stage.USER_ACTION || foreground.get() != activity) return;
            PendingIntent action = confirmationId.equals(state.id) ? confirmation : null;
            if (action == null) {
                // NotificationManager retains our scoped PendingIntent across ordinary process recreation.
                for (StatusBarNotification item : activity.getSystemService(NotificationManager.class).getActiveNotifications()) {
                    if (CHANNEL.equals(item.getTag()) && item.getId() == NOTICE
                        && state.id.equals(item.getNotification().extras.getString("operation_id"))) action = item.getNotification().contentIntent;
                }
            }
            if (action == null) {
                new AlertDialog.Builder(activity).setTitle("Подтверждение недоступно")
                    .setMessage("Android не сохранил окно подтверждения. Можно отменить незавершённую установку; Agent Hub и его данные останутся. Перед повтором нужно дождаться результата отмены от Android.")
                    .setNegativeButton(MainActivity.interfaceText(activity, R.string.hub_keep), null)
                    .setPositiveButton(MainActivity.interfaceText(activity, R.string.hub_cancel_install), (dialog, which) -> cancelOwnedSession(activity, state.id)).show();
                return;
            }
            save(activity, state.confirmationOpened());
            action.send();
        } catch (Exception error) { diagnostic("CONFIRMATION_LAUNCH_FAILED"); }
    }

    static synchronized void cancelOwnedSession(Context context, String id) {
        try {
            UpdateInstallState state = require(context, id);
            if (state.terminal() || state.external || state.session < 0) return;
            PackageInstaller installer = context.getPackageManager().getPackageInstaller();
            boolean owned = installer.getMySessions().stream().anyMatch(item -> item.getSessionId() == state.session
                && BuildConfig.APPLICATION_ID.equals(item.getAppPackageName()));
            if (!owned) { diagnostic("OWNED_SESSION_UNAVAILABLE"); return; }
            installer.abandonSession(state.session);
            // A sealed session's terminal status must still arrive through its original bound callback.
            // Successful abandon is not proof that a possibly committed install failed.
            save(context, state.localFailure("CANCEL_REQUESTED", state.stage != UpdateInstallState.Stage.WRITING));
            changed(context);
        } catch (Exception error) { diagnostic("CANCEL_RESULT_UNKNOWN"); }
    }

    private static void notifyConfirmation(Context context) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        manager.createNotificationChannel(new NotificationChannel(CHANNEL, MainActivity.interfaceText(context, R.string.hub_update_title), NotificationManager.IMPORTANCE_DEFAULT));
        if (Build.VERSION.SDK_INT >= 33 && context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return;
        android.os.Bundle extras = new android.os.Bundle();
        extras.putString("operation_id", confirmationId);
        Notification notice = new Notification.Builder(context, CHANNEL)
            .setSmallIcon(app.agenthub.mobile.R.drawable.ic_agent_hub)
            .setContentTitle(MainActivity.interfaceText(context, R.string.hub_update_notification_title))
            .setContentText(MainActivity.interfaceText(context, R.string.hub_update_notification_body))
            .setContentIntent(confirmation).addExtras(extras).setAutoCancel(false).build();
        try { manager.notify(CHANNEL, NOTICE, notice); }
        catch (Exception error) { diagnostic("NOTIFICATION_UNAVAILABLE"); }
    }

    private static void clearConfirmation(Context context) {
        if (confirmation != null) confirmation.cancel();
        confirmation = null; confirmationId = "";
        try { context.getSystemService(NotificationManager.class).cancel(CHANNEL, NOTICE); }
        catch (Exception error) { diagnostic("NOTIFICATION_UNAVAILABLE"); }
    }

    private static void changed(Context context) {
        MainActivity activity = foreground.get();
        if (activity != null) activity.runOnUiThread(() -> resume(activity));
    }

    private static UpdateInstallState require(Context context, String id) {
        UpdateInstallState state = read(context);
        if (state == null || !state.id.equals(id)) throw new IllegalStateException("STALE_OPERATION");
        return state;
    }

    static File file(Context context, UpdateInstallState state) throws Exception {
        File apk = new File(new File(context.getCacheDir(), "updates"), "AgentHub-Mobile-" + state.version + ".apk");
        VerifiedUpdateFileProvider.uriFor(context, apk); // canonical path, filename and private-parent authority
        return apk;
    }

    private static void verify(Context context, File apk, UpdateInstallState state) throws Exception {
        if (!context.getPackageManager().canRequestPackageInstalls()) {
            // Download preparation can precede permission; dispatch and commit may not.
            if (state.stage != UpdateInstallState.Stage.READY) throw new IllegalStateException("SOURCE_PERMISSION");
        }
        if (!apk.getCanonicalFile().equals(file(context, state).getCanonicalFile())) throw new IllegalStateException("APK_PATH");
        UpdateArtifact.verifyBytes(apk, state.bytes, state.sha256);
        PackageManager manager = context.getPackageManager();
        int flags = Build.VERSION.SDK_INT >= 28 ? PackageManager.GET_SIGNING_CERTIFICATES : PackageManager.GET_SIGNATURES;
        PackageInfo candidate = manager.getPackageArchiveInfo(apk.getPath(), flags);
        PackageInfo installed = manager.getPackageInfo(BuildConfig.APPLICATION_ID, flags);
        if (candidate == null) throw new IllegalStateException("APK_PARSE");
        UpdateArtifact.verifyIdentity(BuildConfig.APPLICATION_ID, candidate.packageName,
            Build.VERSION.SDK_INT >= 28 ? installed.getLongVersionCode() : installed.versionCode,
            Build.VERSION.SDK_INT >= 28 ? candidate.getLongVersionCode() : candidate.versionCode,
            state.version, signers(installed), signers(candidate));
    }

    private static byte[][] signers(PackageInfo info) {
        Signature[] values = Build.VERSION.SDK_INT >= 28
            ? info.signingInfo == null ? null : info.signingInfo.getApkContentsSigners() : info.signatures;
        return values == null ? null : Arrays.stream(values).map(Signature::toByteArray).toArray(byte[][]::new);
    }

    static String resultCode(String raw) {
        if (raw == null) return "PLATFORM_RESULT";
        // No arbitrary status message, URLs, APK paths or private OEM payload enter the receipt or UI.
        java.util.regex.Matcher code = java.util.regex.Pattern.compile("^(INSTALL_FAILED_[A-Z0-9_]{1,30})(?::|$)").matcher(raw);
        return code.find() ? code.group(1) : "PLATFORM_RESULT";
    }

    static String reason(Exception error) {
        String message = error.getMessage();
        if (message != null && message.matches("APK_(SIZE|HASH|PACKAGE|VERSION|SIGNER|PARSE|PATH)")) return message;
        if ("SOURCE_PERMISSION".equals(message)) return message;
        if ("ACTIVITY_NOT_VISIBLE".equals(message)) return message;
        if (message != null && message.matches("HTTP_[1-5][0-9]{2}")) return message;
        if (error instanceof java.io.FileNotFoundException) return "APK_PATH";
        if (error instanceof SecurityException) return "SECURITY_EXCEPTION";
        if (error instanceof java.io.IOException) return "IO_EXCEPTION";
        return "INSTALL_EXCEPTION";
    }

    static void diagnostic(String stage) { Log.w("AgentHubUpdate", "stage=" + stage); }

    static void checkStage(Context context, String id, String stage) {
        java.util.UUID.fromString(id);
        if (!stage.matches("[A-Z0-9_]{1,64}")) throw new IllegalArgumentException("Invalid diagnostic stage");
        String value = "check=" + id + " stage=" + stage;
        // Observability cannot change download/install outcomes. At most one bounded check is retained.
        try { context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString("last-check", value).apply(); }
        catch (Exception error) { diagnostic("CHECK_DIAGNOSTIC_UNAVAILABLE"); }
        Log.i("AgentHubUpdate", value);
    }

    static synchronized void checkVerified(Context context, String id, int version, String hash) {
        UpdateInstallState state = read(context);
        checkStage(context, id, "VERIFIED");
        if (state != null && state.version == version && state.sha256.equals(hash))
            Log.i("AgentHubUpdate", "check=" + id + " update=" + state.id + " stage=VERIFIED");
    }
}
