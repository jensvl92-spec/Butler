package com.aiha.app;

import android.app.Application;
import android.content.SharedPreferences;
import android.os.Build;
import android.util.Log;

public class ButlerApplication extends Application {
    public static final String PREFS_NAME = "butler_crash_prefs";
    public static final String KEY_LAST_CRASH = "last_crash_trace";
    public static final String KEY_LAST_STAGE = "last_lifecycle_stage";

    @Override
    public void onCreate() {
        super.onCreate();
        final Thread.UncaughtExceptionHandler previousHandler = Thread.getDefaultUncaughtExceptionHandler();

        Thread.setDefaultUncaughtExceptionHandler((thread, throwable) -> {
            try {
                SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
                String stage = prefs.getString(KEY_LAST_STAGE, "unknown");
                String report = "Butler Crash Report (v3.9.3)\n"
                    + "Device: " + Build.MANUFACTURER + " " + Build.MODEL
                    + " (Android " + Build.VERSION.RELEASE + ", API " + Build.VERSION.SDK_INT + ")\n"
                    + "Thread: " + thread.getName() + "\n"
                    + "Last Stage: " + stage + "\n\n"
                    + Log.getStackTraceString(throwable);

                Log.e("ButlerCrash", report);
                prefs.edit().putString(KEY_LAST_CRASH, report).commit();
            } catch (Throwable ignored) {
            } finally {
                if (previousHandler != null) {
                    previousHandler.uncaughtException(thread, throwable);
                }
            }
        });
    }
}
