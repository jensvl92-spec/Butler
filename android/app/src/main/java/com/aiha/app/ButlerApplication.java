package com.aiha.app;

import android.app.Application;
import android.content.SharedPreferences;
import android.os.Build;
import android.util.Log;
import com.google.firebase.FirebaseApp;
import com.google.firebase.appcheck.FirebaseAppCheck;
import com.google.firebase.appcheck.playintegrity.PlayIntegrityAppCheckProviderFactory;
import com.google.firebase.crashlytics.FirebaseCrashlytics;

public class ButlerApplication extends Application {
    public static final String PREFS_NAME = "butler_crash_prefs";
    public static final String KEY_LAST_CRASH = "last_crash_trace";
    public static final String KEY_LAST_STAGE = "last_lifecycle_stage";

    @Override
    public void onCreate() {
        super.onCreate();
        initFirebaseSecurityAndCrashlytics();

        final Thread.UncaughtExceptionHandler previousHandler = Thread.getDefaultUncaughtExceptionHandler();

        Thread.setDefaultUncaughtExceptionHandler((thread, throwable) -> {
            try {
                SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
                String stage = prefs.getString(KEY_LAST_STAGE, "unknown");
                String report = "Butler Crash Report (v" + BuildConfig.VERSION_NAME + ")\n"
                    + "Device: " + Build.MANUFACTURER + " " + Build.MODEL
                    + " (Android " + Build.VERSION.RELEASE + ", API " + Build.VERSION.SDK_INT + ")\n"
                    + "Thread: " + thread.getName() + "\n"
                    + "Last Stage: " + stage + "\n\n"
                    + Log.getStackTraceString(throwable);

                Log.e("ButlerCrash", report);
                prefs.edit().putString(KEY_LAST_CRASH, report).commit();

                try {
                    if (!FirebaseApp.getApps(this).isEmpty()) {
                        FirebaseCrashlytics crashlytics = FirebaseCrashlytics.getInstance();
                        crashlytics.setCustomKey("last_lifecycle_stage", stage);
                        crashlytics.recordException(throwable);
                    }
                } catch (Throwable ignored) {
                }
            } catch (Throwable ignored) {
            } finally {
                if (previousHandler != null) {
                    previousHandler.uncaughtException(thread, throwable);
                }
            }
        });
    }

    /**
     * Safely initializes Firebase Crashlytics and Firebase App Check (Play Integrity in release,
     * Debug provider in debug builds) ONLY when FirebaseApp is configured (google-services.json present).
     */
    private void initFirebaseSecurityAndCrashlytics() {
        try {
            if (FirebaseApp.getApps(this).isEmpty()) {
                FirebaseApp.initializeApp(this);
            }
            if (FirebaseApp.getApps(this).isEmpty()) {
                Log.i("ButlerFirebase", "Firebase not configured in this build (BYOK without google-services.json); Crashlytics & App Check skipped.");
                return;
            }

            FirebaseCrashlytics crashlytics = FirebaseCrashlytics.getInstance();
            crashlytics.setCrashlyticsCollectionEnabled(!BuildConfig.DEBUG);
            crashlytics.setCustomKey("app_version", BuildConfig.VERSION_NAME);

            FirebaseAppCheck appCheck = FirebaseAppCheck.getInstance();
            if (BuildConfig.DEBUG) {
                try {
                    Class<?> debugFactoryCls = Class.forName("com.google.firebase.appcheck.debug.DebugAppCheckProviderFactory");
                    Object factory = debugFactoryCls.getMethod("getInstance").invoke(null);
                    appCheck.installAppCheckProviderFactory((com.google.firebase.appcheck.AppCheckProviderFactory) factory);
                } catch (Throwable e) {
                    Log.w("ButlerFirebase", "DebugAppCheckProviderFactory unavailable: " + e.getMessage());
                }
            } else {
                appCheck.installAppCheckProviderFactory(PlayIntegrityAppCheckProviderFactory.getInstance());
            }
            Log.i("ButlerFirebase", "Firebase Crashlytics & App Check initialized.");
        } catch (Throwable t) {
            Log.w("ButlerFirebase", "Optional Firebase init skipped: " + t.getMessage());
        }
    }
}
