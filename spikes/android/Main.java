package org.dreamspan.spike;

import android.app.Activity;
import android.content.Context;
import android.net.Uri;
import android.os.Bundle;
import android.os.SystemClock;
import android.view.ViewGroup;
import android.webkit.*;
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

    // Run once per process, including across orientation changes and Activity recreation.
    private static synchronized CompletableFuture<String[]> boot(Context app) {
        if (startup != null) return startup;
        startup = new CompletableFuture<>();
        new Thread(() -> {
            try {
                long start = SystemClock.elapsedRealtime();
                File home = app.getNoBackupFilesDir();
                File root = new File(home, "runtime");
                File complete = new File(root, ".complete");
                if (!complete.isFile() || complete.lastModified() < new File(app.getPackageCodePath()).lastModified()) {
                    deleteTree(root);
                    unpack(app, root);
                    Files.createFile(complete.toPath());
                }
                long unpackMs = SystemClock.elapsedRealtime() - start;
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
                parts[2] += " · unpack " + unpackMs + " ms";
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
        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        layout.setOnApplyWindowInsetsListener((view, insets) -> {
            view.setPadding(insets.getSystemWindowInsetLeft(), insets.getSystemWindowInsetTop(),
                insets.getSystemWindowInsetRight(), insets.getSystemWindowInsetBottom());
            return insets;
        });
        status = new TextView(this);
        status.setText("Preparing offline Dreamspan and checking a synthetic story…");
        layout.addView(status, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        web = new WebView(this);
        layout.addView(web, new LinearLayout.LayoutParams(-1, 0, 1));
        setContentView(layout);
        boot(getApplicationContext()).whenComplete((parts, error) -> runOnUiThread(() -> {
            if (isDestroyed()) return;
            if (error != null) {
                status.setText("Startup failed. " + error);
                return;
            }
            status.setText("Synthetic only · " + parts[2]);
            showClient("http://127.0.0.1:" + parts[0], parts[1]);
        }));
    }

    private void showClient(String origin, String cookie) {
        WebSettings settings = web.getSettings();
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        web.setWebViewClient(new WebViewClient() {
            private boolean local(Uri uri) {
                return "http".equals(uri.getScheme()) && origin.equals("http://" + uri.getEncodedAuthority());
            }
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return !local(request.getUrl());
            }
            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                if (local(request.getUrl())) return null;
                return new WebResourceResponse("text/plain", "utf-8", new ByteArrayInputStream(new byte[0]));
            }
            @Override public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) status.setText("WebView failed. " + error.getDescription());
            }
        });
        CookieManager cookies = CookieManager.getInstance();
        cookies.setAcceptThirdPartyCookies(web, false);
        cookies.setCookie(origin + "/", cookie + "; Path=/; HttpOnly; SameSite=Strict", ok -> {
            if (!isDestroyed() && ok) web.loadUrl(origin + "/");
            else if (!ok) status.setText("WebView refused the private session");
        });
    }

    @Override protected void onDestroy() {
        ((ViewGroup)web.getParent()).removeView(web);
        web.destroy();
        super.onDestroy();
    }
}
