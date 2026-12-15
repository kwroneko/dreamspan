package org.dreamspan.alpha;

import android.app.*;
import android.content.Intent;
import android.os.*;
import java.io.File;

/** Briefly keep an already-streaming reply alive when the user leaves the Activity. */
public final class ReplyService extends Service {
    private static final String CHANNEL = "replies";
    private final Handler timer = new Handler(Looper.getMainLooper());
    private long deadline;
    private int idleChecks;

    @Override public IBinder onBind(Intent intent) { return null; }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        getSystemService(NotificationManager.class).createNotificationChannel(
            new NotificationChannel(CHANNEL, "Replies in progress", NotificationManager.IMPORTANCE_LOW));
        PendingIntent open = PendingIntent.getActivity(this, 0, new Intent(this, Main.class),
            PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        Notification notification = new Notification.Builder(this, CHANNEL)
            .setContentTitle("Dreamspan").setContentText("Finishing a reply…")
            .setSmallIcon(android.R.drawable.stat_notify_chat).setContentIntent(open)
            .setOngoing(true).setOnlyAlertOnce(true).build();
        try {
            startForeground(1, notification);
        } catch (RuntimeException unavailable) {
            stopSelf();
            return START_NOT_STICKY;
        }
        if (deadline == 0) {
            deadline = SystemClock.elapsedRealtime() + 145_000;
            check();
        }
        return START_NOT_STICKY;
    }

    private void check() {
        if (new File(getNoBackupFilesDir(), "streaming").exists()) idleChecks = 0;
        else idleChecks++;
        // Leave a grace period for the final transaction and adjacent tool calls.
        if (idleChecks >= 4 || SystemClock.elapsedRealtime() >= deadline) stopSelf();
        else timer.postDelayed(this::check, 1000);
    }

    @Override public void onTimeout(int startId) { stopSelf(); }
    @Override public void onTimeout(int startId, int type) { stopSelf(); }
    @Override public void onDestroy() {
        timer.removeCallbacksAndMessages(null);
        super.onDestroy();
    }
}
