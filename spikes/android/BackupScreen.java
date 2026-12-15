package org.dreamspan.alpha;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ContentResolver;
import android.content.Intent;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.text.InputType;
import android.view.View;
import android.widget.*;
import java.io.*;
import java.security.GeneralSecurityException;
import java.util.Arrays;

/** The maintenance screen is available only in a cold process, before starting Node. */
final class BackupScreen {
    private static final int SAVE = 4821, RESTORE = 4822;
    // Main-thread state. A running operation survives rotation without retaining an Activity.
    private static BackupScreen attached;
    private static boolean busy;
    private static String message = "";
    private static char[] pendingPassword;

    private final Activity activity;
    private final File home;
    private final TextView status;
    private final ProgressBar progress;
    private final Button save, restore, open;
    private AlertDialog dialog;

    static void show(Activity activity, File home, Runnable onOpen) {
        attached = new BackupScreen(activity, home, onOpen);
    }

    static void onDestroy(Activity activity) {
        if (attached != null && attached.activity == activity) {
            if (attached.dialog != null) attached.dialog.dismiss();
            attached = null;
        }
    }

    private BackupScreen(Activity activity, File home, Runnable onOpen) {
        this.activity = activity;
        this.home = home;
        int pad = Math.round(24 * activity.getResources().getDisplayMetrics().density);
        ScrollView scroll = new ScrollView(activity);
        scroll.setOnApplyWindowInsetsListener((view, insets) -> {
            view.setPadding(insets.getSystemWindowInsetLeft(), insets.getSystemWindowInsetTop(),
                insets.getSystemWindowInsetRight(), insets.getSystemWindowInsetBottom());
            return insets;
        });
        LinearLayout panel = new LinearLayout(activity);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setPadding(pad, pad, pad, pad);
        scroll.addView(panel);
        TextView title = new TextView(activity);
        title.setText("Dreamspan backups");
        title.setTextSize(25);
        panel.addView(title);
        TextView details = new TextView(activity);
        details.setText("Your library is closed. Backups include chats, media, settings and API keys. "
            + "Keep the backup and its passphrase somewhere safe. Uninstalling the app erases local data.");
        details.setTextSize(16);
        details.setPadding(0, pad, 0, pad);
        panel.addView(details);
        save = button(panel, "Create encrypted backup", () -> password(null));
        restore = button(panel, "Restore a backup", () -> choose(RESTORE));
        progress = new ProgressBar(activity);
        panel.addView(progress);
        status = new TextView(activity);
        status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        status.setPadding(0, pad, 0, pad);
        panel.addView(status);
        open = button(panel, "Open Dreamspan", () -> {
            attached = null;
            message = "";
            onOpen.run();
        });
        update();
        activity.setContentView(scroll);
    }

    private Button button(LinearLayout panel, String label, Runnable action) {
        Button button = new Button(activity);
        button.setText(label);
        button.setAllCaps(false);
        button.setOnClickListener(v -> action.run());
        panel.addView(button);
        return button;
    }

    private void update() {
        save.setEnabled(!busy && new File(home, "state/dreamspan.db").isFile());
        restore.setEnabled(!busy);
        open.setEnabled(!busy);
        status.setText(message);
        progress.setVisibility(busy ? View.VISIBLE : View.GONE);
    }

    private void choose(int request) {
        Intent picker = new Intent(request == SAVE ? Intent.ACTION_CREATE_DOCUMENT : Intent.ACTION_OPEN_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE);
        if (request == SAVE) {
            picker.setType("application/octet-stream");
            picker.putExtra(Intent.EXTRA_TITLE, "Dreamspan-" + android.text.format.DateFormat.format(
                "yyyyMMdd-HHmmss", System.currentTimeMillis()) + ".dreamspan");
        } else picker.setType("*/*");
        try {
            activity.startActivityForResult(picker, request);
        } catch (RuntimeException unavailable) {
            if (pendingPassword != null) Arrays.fill(pendingPassword, '\0');
            pendingPassword = null;
            message = "Could not open the system file picker.";
            update();
        }
    }

    static boolean onResult(Activity activity, int request, int result, Intent data) {
        if (request != SAVE && request != RESTORE) return false;
        char[] password = pendingPassword;
        pendingPassword = null;
        Uri uri = data == null ? null : data.getData();
        if (attached != null && attached.activity == activity && !busy && result == Activity.RESULT_OK) {
            if (uri == null || !"content".equals(uri.getScheme())) {
                message = "Please select a document in the system file picker.";
                attached.update();
            } else if (request == RESTORE) attached.password(uri);
            else if (password == null) {
                message = "Android restarted the app. Please create the backup again.";
                attached.update();
            } else {
                attached.transfer(uri, password, false);
                return true;
            }
        }
        if (password != null) Arrays.fill(password, '\0');
        return true;
    }

    private EditText field(LinearLayout fields, String hint) {
        EditText edit = new EditText(activity);
        edit.setHint(hint);
        edit.setSingleLine(true);
        edit.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        edit.setSaveEnabled(false);
        fields.addView(edit);
        return edit;
    }

    private void password(Uri source) {
        boolean replacing = source != null;
        LinearLayout fields = new LinearLayout(activity);
        fields.setOrientation(LinearLayout.VERTICAL);
        EditText first = field(fields, "Passphrase");
        EditText confirm = replacing ? null : field(fields, "Repeat passphrase");
        dialog = new AlertDialog.Builder(activity)
            .setTitle(replacing ? "Replace this library?" : "Protect your backup")
            .setMessage(replacing
                ? "Restore only your own trusted backup. It will replace all current chats, settings and keys. "
                    + "Make a backup first to keep them."
                : "Use at least 12 characters. If you lose this passphrase, the backup cannot be recovered.")
            .setView(fields)
            .setNegativeButton("Cancel", null)
            .setPositiveButton(replacing ? "Replace library" : "Choose destination", null)
            .create();
        dialog.show();
        dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(button -> {
            if (first.length() < (replacing ? 1 : 12)) {
                first.setError(replacing ? "Enter the passphrase" : "Use at least 12 characters");
                return;
            }
            if (!replacing && !android.text.TextUtils.equals(first.getText(), confirm.getText())) {
                confirm.setError("Passphrases must match");
                return;
            }
            char[] password = new char[first.length()];
            first.getText().getChars(0, password.length, password, 0);
            first.getText().clear();
            if (confirm != null) confirm.getText().clear();
            dialog.dismiss();
            if (replacing) transfer(source, password, true);
            else {
                pendingPassword = password;
                choose(SAVE);
            }
        });
    }

    private void transfer(Uri uri, char[] password, boolean restoring) {
        busy = true;
        message = restoring ? "Checking and restoring your backup…" : "Encrypting your backup…";
        update();
        ContentResolver resolver = activity.getApplicationContext().getContentResolver();
        File directory = home;
        new Thread(() -> {
            String result;
            try {
                if (restoring) {
                    try (InputStream input = resolver.openInputStream(uri)) {
                        if (input == null) throw new IOException();
                        Backup.restore(directory, input, password);
                    }
                    result = "Backup restored. Open Dreamspan to continue.";
                } else {
                    try (OutputStream output = resolver.openOutputStream(uri, "wt")) {
                        if (output == null) throw new IOException();
                        Backup.save(directory, output, password);
                    }
                    result = "Encrypted backup saved.";
                }
            } catch (GeneralSecurityException | IOException | RuntimeException error) {
                result = restoring
                    ? "Could not restore. Check the passphrase, backup file and available storage."
                    : "Backup failed. Remove any incomplete file, check free space and try another destination.";
            } finally {
                Arrays.fill(password, '\0');
            }
            String text = result;
            new Handler(Looper.getMainLooper()).post(() -> {
                busy = false;
                message = text;
                if (attached != null) attached.update();
            });
        }, "DreamspanBackup").start();
    }
}
