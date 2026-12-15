package org.dreamspan.alpha;

import android.app.Activity;
import android.content.ClipData;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.webkit.*;
import android.widget.Toast;
import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import org.json.JSONObject;

/** System document pickers only. Never expose a filesystem path or a JS object to a page. */
final class Documents extends WebChromeClient {
    private static final int IMPORT = 210, EXPORT = 211;
    private final Activity activity;
    private final String origin, cookie;
    private ValueCallback<Uri[]> pending;
    private File saving;
    private boolean fetching;

    Documents(Activity activity, String origin, String cookie) {
        this.activity = activity;
        this.origin = origin;
        this.cookie = cookie;
    }

    private void notice(String message) {
        Toast.makeText(activity.getApplicationContext(), message, Toast.LENGTH_LONG).show();
    }

    @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
        if (pending != null || view.getUrl() == null || !view.getUrl().startsWith(origin + "/")) return false;
        // A provider may classify CHARX, JSONL or even JSON as arbitrary binary.
        // Dreamspan inspects the actual bytes after selection.
        Intent picker = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
            .setType("*/*").putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE);
        pending = callback;
        try {
            activity.startActivityForResult(picker, IMPORT);
        } catch (RuntimeException unavailable) {
            pending = null;
            callback.onReceiveValue(null);
            notice("Could not open the file picker.");
        }
        return true;
    }

    private static boolean document(Uri uri) {
        return uri != null && "content".equals(uri.getScheme()) && uri.getAuthority() != null;
    }

    boolean onResult(int request, int result, Intent data) {
        Uri uri = result == Activity.RESULT_OK && data != null ? data.getData() : null;
        if (request == IMPORT) {
            if (pending == null) return true;
            ValueCallback<Uri[]> callback = pending;
            pending = null;
            ArrayList<Uri> files = new ArrayList<>();
            ClipData items = result == Activity.RESULT_OK && data != null ? data.getClipData() : null;
            if (items == null) {
                if (document(uri)) files.add(uri);
            } else {
                for (int i = 0; i < items.getItemCount(); i++) {
                    Uri item = items.getItemAt(i).getUri();
                    if (document(item)) files.add(item);
                }
            }
            callback.onReceiveValue(files.isEmpty() ? null : files.toArray(new Uri[0]));
            return true;
        }
        if (request != EXPORT) return false;
        File file = saving;
        saving = null;
        if (file == null) {
            notice("Dreamspan restarted. Please export again.");
            return true;
        }
        if (!document(uri)) file.delete();
        else new Thread(() -> {
            boolean ok = false;
            try (InputStream input = new FileInputStream(file);
                 OutputStream output = activity.getContentResolver().openOutputStream(uri, "wt")) {
                copy(input, output);
                ok = true;
            } catch (IOException | RuntimeException error) {
                ok = false;
            } finally {
                file.delete();
            }
            final String message = ok ? "Export saved." : "Could not finish saving. Check available storage.";
            activity.runOnUiThread(() -> notice(message));
        }, "DreamspanSave").start();
        return true;
    }

    static void clearCache(Context app) {
        File[] files = app.getCacheDir().listFiles((dir, name) -> name.startsWith("dreamspan-export-"));
        if (files != null) for (File file : files) file.delete();
    }

    private static void copy(InputStream input, OutputStream output) throws IOException {
        if (output == null) throw new IOException("Missing output");
        byte[] buffer = new byte[65536];
        int n;
        while ((n = input.read(buffer)) != -1) output.write(buffer, 0, n);
    }

    void download(Uri uri) {
        if (uri.toString().startsWith(origin + "/") && Arrays.asList(
                "/files/raw", "/files/attachment", "/files/zip", "/library/media").contains(uri.getEncodedPath())) {
            fetch(uri.toString(), null);
        } else notice("This download is unavailable in the Android alpha.");
    }

    void export(Uri uri) {
        if ("/_android/download".equals(uri.getPath())) {
            String key = uri.getQueryParameter("key");
            if (key != null) fetch(origin + "/library/download?key=" + Uri.encode(key), null);
        } else if ("/_android/export".equals(uri.getPath())) {
            try {
                String body = new JSONObject().put("refId", uri.getQueryParameter("refId"))
                    .put("format", uri.getQueryParameter("format")).toString();
                fetch(origin + "/library/export", body);
            } catch (org.json.JSONException invalid) { notice("Invalid export."); }
        }
    }

    private void fetch(String url, String body) {
        if (fetching || saving != null) {
            notice("Finish the previous export first.");
            return;
        }
        fetching = true;
        new Thread(() -> {
            HttpURLConnection connection = null;
            File temp = null;
            try {
                connection = (HttpURLConnection)new URL(url).openConnection(Proxy.NO_PROXY);
                connection.setInstanceFollowRedirects(false);
                connection.setConnectTimeout(5000);
                connection.setReadTimeout(120000);
                connection.setUseCaches(false);
                connection.setRequestProperty("Cookie", cookie);
                if (body != null) {
                    connection.setDoOutput(true);
                    connection.setRequestProperty("Content-Type", "application/json");
                    try (OutputStream out = connection.getOutputStream()) {
                        out.write(body.getBytes(StandardCharsets.UTF_8));
                    }
                }
                if (connection.getResponseCode() != 200) throw new IOException("Export refused");
                temp = File.createTempFile("dreamspan-export-", ".tmp", activity.getCacheDir());
                try (InputStream in = connection.getInputStream(); OutputStream out = new FileOutputStream(temp)) {
                    copy(in, out);
                }
                String disposition = connection.getHeaderField("Content-Disposition");
                String mime = connection.getContentType();
                String marker = "filename*=UTF-8''";
                String name = disposition != null && disposition.contains(marker)
                    ? Uri.decode(disposition.substring(disposition.indexOf(marker) + marker.length()))
                    : URLUtil.guessFileName(url, disposition, mime);
                File complete = temp;
                activity.runOnUiThread(() -> choose(complete, name, mime));
            } catch (IOException | RuntimeException failure) {
                if (temp != null) temp.delete();
                activity.runOnUiThread(() -> { fetching = false; notice("Could not prepare the export."); });
            } finally {
                if (connection != null) connection.disconnect();
            }
        }, "DreamspanExport").start();
    }

    private void choose(File file, String name, String mime) {
        fetching = false;
        if (activity.isDestroyed() || activity.isFinishing()) { file.delete(); return; }
        saving = file;
        try {
            activity.startActivityForResult(new Intent(Intent.ACTION_CREATE_DOCUMENT)
                .addCategory(Intent.CATEGORY_OPENABLE)
                .setType(mime == null ? "application/octet-stream" : mime.split(";")[0])
                .putExtra(Intent.EXTRA_TITLE, name.replace('/', '_').replace((char)92, '_')), EXPORT);
        } catch (RuntimeException unavailable) {
            file.delete();
            saving = null;
            notice("Could not open the destination picker.");
        }
    }

    void destroy() {
        if (pending != null) pending.onReceiveValue(null);
        if (saving != null) saving.delete();
    }
}
