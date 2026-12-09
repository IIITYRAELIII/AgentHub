import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

const ROOT = path.resolve(import.meta.dirname, "..", "..");

test("Android build supports a checkout path with non-ASCII characters", async () => {
  const properties = await readFile(path.join(ROOT, "AndroidApp", "gradle.properties"), "utf8");
  assert.match(properties, /^android\.overridePathCheck=true$/mu);
});

test("Android update provider exposes only verified cache files and is not exported", async () => {
  const [manifest, provider, gradle] = await Promise.all([
    readFile(path.join(ROOT, "AndroidApp", "app", "src", "main", "AndroidManifest.xml"), "utf8"),
    readFile(path.join(
      ROOT,
      "AndroidApp", "app", "src", "main", "java", "app", "agenthub", "mobile",
      "VerifiedUpdateFileProvider.java",
    ), "utf8"),
    readFile(path.join(ROOT, "AndroidApp", "app", "build.gradle"), "utf8"),
  ]);
  assert.match(manifest, /android:name="\.VerifiedUpdateFileProvider"/u);
  assert.match(manifest, /android:exported="false"/u);
  assert.match(manifest, /android:name="android\.permission\.REQUEST_INSTALL_PACKAGES"/u);
  assert.match(provider, /new File\(context\.getCacheDir\(\), "updates"\)/u);
  assert.match(provider, /AgentHub-Mobile-/u);
  assert.match(provider, /ParcelFileDescriptor\.MODE_READ_ONLY/u);
  assert.match(gradle, /gradleProperty\("agentHubVersionCode"\)/u);
  assert.match(gradle, /gradleProperty\("agentHubVersionName"\)/u);
});

test("Android system Back stays inside Agent Hub while the WebView has an in-app destination", async () => {
  const [activity, manifest] = await Promise.all([
    readFile(path.join(
      ROOT,
      "AndroidApp", "app", "src", "main", "java", "app", "agenthub", "mobile", "MainActivity.java",
    ), "utf8"),
    readFile(path.join(ROOT, "AndroidApp", "app", "src", "main", "AndroidManifest.xml"), "utf8"),
  ]);
  assert.match(manifest, /android:enableOnBackInvokedCallback="true"/u);
  assert.match(activity, /import android\.window\.OnBackInvokedCallback;/u);
  assert.match(activity, /registerOnBackInvokedCallback\([\s\S]*OnBackInvokedDispatcher\.PRIORITY_DEFAULT/u);
  assert.match(activity, /unregisterOnBackInvokedCallback\(backCallback\)/u);
  assert.match(activity, /public void onBackPressed\(\) \{\s*handleBackNavigation\(\);/u);
  assert.match(activity, /window\.AgentHub\.navigateBack/u);
  assert.match(activity, /if \("true"\.equalsIgnoreCase\(String\.valueOf\(handled\)\)\) return;/u);
  assert.match(activity, /private void finishBackNavigation\(\)[\s\S]*if \(webView != null\) return;[\s\S]*finish\(\);/u);
  assert.doesNotMatch(activity, /webView\.goBack\(\)/u);
});
