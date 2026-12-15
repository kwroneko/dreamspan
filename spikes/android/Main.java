package org.dreamspan.alpha;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.view.Gravity;
import android.view.Window;
import android.widget.Toast;
import android.widget.ProgressBar;
import android.content.Context;
import android.net.Uri;
import android.os.Bundle;
import android.os.SystemClock;
import android.view.ViewGroup;
import android.webkit.*;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.file.Files;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

public final class Main extends Activity {
    private static native int startNode(String entry, String result);
    private static CompletableFuture<String[]> startup;
    private WebView web;
    private TextView status;
    private LinearLayout loading;
    private Documents documents;
    private File home;
    private boolean maintenance;
    private boolean closing;

    // Run once per process, including across orientation changes and Activity recreation.
    private static synchronized CompletableFuture<String[]> boot(Context app) {
        if (startup != null) return startup;
        startup = new CompletableFuture<>();
        new Thread(() -> {
            try {
                File home = app.getNoBackupFilesDir();
                Backup.recover(home);
                Documents.clearCache(app);
                File root = new File(home, "runtime");
                File complete = new File(root, ".complete");
                if (!complete.isFile() || complete.lastModified() != new File(app.getPackageCodePath()).lastModified()) {
                    deleteTree(root);
                    unpack(app, root);
                    Files.createFile(complete.toPath());
                    complete.setLastModified(new File(app.getPackageCodePath()).lastModified());
                }

                File result = new File(home, "ready-" + UUID.randomUUID());
                System.loadLibrary("c++_shared");
                System.loadLibrary("node");
                System.loadLibrary("bridge");
                // V8 needs more stack than a default Java thread on Android.
                new Thread(null, () -> {
                    try {
                        int code = startNode(new File(root, "boot.mjs").getPath(), result.getPath());
                        startup.completeExceptionally(new IOException("Node exited with " + code));
                    } catch (Throwable ex) {
                        startup.completeExceptionally(ex);
                    }
                }, "DreamspanNode", 8 * 1024 * 1024).start();
                long deadline = SystemClock.elapsedRealtime() + 120000;
                while (!result.isFile() && !startup.isDone()) {
                    if (SystemClock.elapsedRealtime() > deadline) throw new IOException("Node startup timed out");
                    Thread.sleep(100);
                }
                if (startup.isDone()) return;
                String[] parts = new String(Files.readAllBytes(result.toPath()), "UTF-8").split("\n");
                Files.delete(result.toPath());
                if (parts.length != 3) throw new IOException(parts[0]);

                startup.complete(parts);
            } catch (Throwable ex) {
                startup.completeExceptionally(ex);
            }
        }, "DreamspanBootstrap").start();
        return startup;
    }

    private static void deleteTree(File file) throws IOException {
        if (!Files.isSymbolicLink(file.toPath()) && file.isDirectory()) {
            for (File child : file.listFiles()) deleteTree(child);
        }
        Files.deleteIfExists(file.toPath());
    }

    private static void unpack(Context app, File root) throws IOException {
        byte[] buffer = new byte[65536];
        try (ZipInputStream zip = new ZipInputStream(app.getAssets().open("runtime.zip"))) {
            ZipEntry entry;
            while ((entry = zip.getNextEntry()) != null) {
                File file = new File(root, entry.getName());
                if (!file.getCanonicalPath().startsWith(root.getCanonicalPath() + "/"))
                    throw new IOException("Invalid asset");
                if (entry.isDirectory()) continue;
                file.getParentFile().mkdirs();
                try (FileOutputStream stream = new FileOutputStream(file)) {
                    int count;
                    while ((count = zip.read(buffer)) != -1) stream.write(buffer, 0, count);
                }
            }
        }
    }

    @Override public void onCreate(Bundle saved) {
        super.onCreate(saved);
        requestWindowFeature(Window.FEATURE_NO_TITLE);
        home = getNoBackupFilesDir();
        if (startup == null && getPreferences(MODE_PRIVATE).getBoolean("maintenance", false)) {
            showBackups();
        } else if (startup == null && !new File(home, "state").exists() && !new File(home, "state.previous").exists()) {
            new AlertDialog.Builder(this).setTitle("Dreamspan Alpha")
                .setMessage("Your library and connection keys stay in this app’s private storage. Your chosen provider receives requests when you use it. Uninstalling erases the library. You can make encrypted backups in Settings → Account.")
                .setCancelable(false)
                .setPositiveButton("Get started", (dialog, button) -> open())
                .setNeutralButton("Restore a backup", (dialog, button) -> {
                    getPreferences(MODE_PRIVATE).edit().putBoolean("maintenance", true).commit();
                    showBackups();
                }).show();
        } else open();
    }

    private void showBackups() {
        maintenance = true;
        BackupScreen.show(this, home, () -> {
            getPreferences(MODE_PRIVATE).edit().remove("maintenance").commit();
            maintenance = false;
            open();
        });
    }

    private void open() {
        FrameLayout layout = new FrameLayout(this);
        layout.setOnApplyWindowInsetsListener((view, insets) -> {
            view.setPadding(insets.getSystemWindowInsetLeft(), insets.getSystemWindowInsetTop(),
                insets.getSystemWindowInsetRight(), insets.getSystemWindowInsetBottom());
            return insets;
        });
        loading = new LinearLayout(this);
        loading.setOrientation(LinearLayout.VERTICAL);
        loading.setGravity(Gravity.CENTER);
        loading.addView(new ProgressBar(this));
        status = new TextView(this);
        status.setText("Opening Dreamspan…");
        status.setGravity(Gravity.CENTER);
        status.setPadding(40, 40, 40, 40);
        loading.addView(status);
        web = new WebView(this);
        layout.addView(web, -1, -1);
        layout.addView(loading, -1, -1);
        setContentView(layout);
        boot(getApplicationContext()).whenComplete((parts, error) -> runOnUiThread(() -> {
            if (isDestroyed() || isFinishing()) return;
            if (error != null) {
                failed("Could not start Dreamspan. Check available storage and restart the app.");
                return;
            }
            showClient("http://127.0.0.1:" + parts[0], parts[1]);
        }));
    }

    private void failed(String reason) {
        web.setVisibility(WebView.GONE);
        loading.setVisibility(WebView.VISIBLE);
        loading.getChildAt(0).setVisibility(WebView.GONE);
        status.setText(reason + "\n\nTap for backup and restore options.");
        status.setOnClickListener(v -> backups());
    }

    private void backups() {
        if (new File(home, "streaming").exists() && startup != null && !startup.isCompletedExceptionally()) {
            Toast.makeText(this, "Wait for the current reply to finish first.", Toast.LENGTH_LONG).show();
            return;
        }
        new AlertDialog.Builder(this).setTitle("Close Dreamspan for backups?")
            .setMessage("Finish saving edits and imports first. Open Dreamspan again to create or restore an encrypted backup while the library is closed.")
            .setNegativeButton("Cancel", null)
            .setPositiveButton("Close for backups", (dialog, button) -> {
                if (!getPreferences(MODE_PRIVATE).edit().putBoolean("maintenance", true).commit()) {
                    Toast.makeText(this, "Could not save your choice.", Toast.LENGTH_LONG).show();
                    return;
                }
                closing = true;
                stopService(new Intent(this, ReplyService.class));
                finishAndRemoveTask();
                // libnode can only be started once in this process. The next launch
                // enters maintenance before any worker opens the SQLite files.
                android.os.Process.killProcess(android.os.Process.myPid());
            }).show();
    }

    private void showClient(String origin, String cookie) {
        documents = new Documents(this, origin, cookie);
        WebSettings settings = web.getSettings();
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        web.setWebChromeClient(documents);
        web.setDownloadListener((url, agent, disposition, mime, size) -> documents.download(Uri.parse(url)));
        web.setWebViewClient(new WebViewClient() {
            private boolean local(Uri uri) {
                return "http".equals(uri.getScheme()) && origin.equals("http://" + uri.getEncodedAuthority());
            }
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (!local(uri)) return true;
                if (!uri.getPath().startsWith("/_android/")) return false;
                if (request.isForMainFrame() && !request.isRedirect() && view.getUrl() != null
                        && local(Uri.parse(view.getUrl()))) {
                    if ("/_android/backups".equals(uri.getPath())) backups();
                    else documents.export(uri);
                }
                return true;
            }
            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                if (local(request.getUrl())) return null;
                return new WebResourceResponse("text/plain", "utf-8", new ByteArrayInputStream(new byte[0]));
            }
            @Override public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) failed("Could not load Dreamspan. " + error.getDescription());
            }
            @Override public void onPageCommitVisible(WebView view, String url) {
                if (local(Uri.parse(url))) {
                    loading.setVisibility(WebView.GONE);
                    web.setVisibility(WebView.VISIBLE);
                }
            }
            @Override public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                recreate();
                return true;
            }
        });
        CookieManager cookies = CookieManager.getInstance();
        cookies.setAcceptThirdPartyCookies(web, false);
        cookies.setCookie(origin + "/", cookie + "; Path=/; HttpOnly; SameSite=Strict", ok -> {
            if (isDestroyed()) return;
            if (ok) web.loadUrl(origin + "/");
            else failed("WebView refused the private session.");
        });
    }

    @Override protected void onActivityResult(int request, int result, Intent data) {
        if (BackupScreen.onResult(this, request, result, data)) return;
        if (documents != null && documents.onResult(request, result, data)) return;
        super.onActivityResult(request, result, data);
    }

    @Override public void onBackPressed() {
        if (maintenance) { moveTaskToBack(true); return; }
        if (web != null && web.canGoBack()) web.goBack();
        else moveTaskToBack(true);
    }

    @Override protected void onPause() {
        if (!maintenance && !closing && !isChangingConfigurations() && new File(home, "streaming").exists()) {
            try {
                startForegroundService(new Intent(this, ReplyService.class));
            } catch (RuntimeException unavailable) {
                Toast.makeText(this, "Android may pause this reply in the background.", Toast.LENGTH_LONG).show();
            }
        }
        super.onPause();
    }

    @Override protected void onResume() {
        super.onResume();
        stopService(new Intent(this, ReplyService.class));
    }

    @Override protected void onDestroy() {
        BackupScreen.onDestroy(this);
        if (documents != null) documents.destroy();
        if (web != null) {
            ((ViewGroup)web.getParent()).removeView(web);
            web.destroy();
        }
        super.onDestroy();
    }
}
