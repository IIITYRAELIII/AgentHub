package app.agenthub.mobile;

import java.io.File;
import java.io.FileInputStream;
import java.security.MessageDigest;
import java.util.Arrays;

final class UpdateArtifact {
    static void verifyBytes(File file, long bytes, String hash) throws Exception {
        if (!file.isFile() || file.length() != bytes || bytes < 1 || bytes > 100L * 1024 * 1024)
            throw new IllegalStateException("APK_SIZE");
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        long total = 0;
        try (FileInputStream input = new FileInputStream(file)) {
            byte[] buffer = new byte[32768];
            for (int count; (count = input.read(buffer)) != -1;) {
                total += count;
                if (total > bytes) throw new IllegalStateException("APK_SIZE");
                digest.update(buffer, 0, count);
            }
        }
        if (total != bytes || file.length() != bytes) throw new IllegalStateException("APK_SIZE");
        StringBuilder actual = new StringBuilder(64);
        for (byte b : digest.digest()) actual.append(String.format(java.util.Locale.ROOT, "%02x", b & 255));
        if (!actual.toString().equals(hash)) throw new IllegalStateException("APK_HASH");
    }

    static void verifyIdentity(String expectedPackage, String actualPackage, long installedVersion,
        long apkVersion, long manifestVersion, byte[][] installedSigners, byte[][] apkSigners) {
        if (!expectedPackage.equals(actualPackage)) throw new IllegalStateException("APK_PACKAGE");
        if (apkVersion != manifestVersion || apkVersion <= installedVersion) throw new IllegalStateException("APK_VERSION");
        // This channel has no signing-key-rotation migration. Require the exact current signer set.
        if (installedSigners == null || apkSigners == null || installedSigners.length == 0
            || installedSigners.length != apkSigners.length) throw new IllegalStateException("APK_SIGNER");
        for (byte[] signer : installedSigners) {
            if (signer == null || signer.length == 0 || Arrays.stream(apkSigners).noneMatch(candidate -> Arrays.equals(signer, candidate)))
                throw new IllegalStateException("APK_SIGNER");
        }
        for (byte[] signer : apkSigners) {
            if (signer == null || signer.length == 0 || Arrays.stream(installedSigners).noneMatch(candidate -> Arrays.equals(signer, candidate)))
                throw new IllegalStateException("APK_SIGNER");
        }
    }
}
