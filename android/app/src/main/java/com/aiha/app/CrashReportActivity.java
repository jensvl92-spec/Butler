package com.aiha.app;

import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.Typeface;
import android.os.Bundle;
import android.view.Gravity;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

public class CrashReportActivity extends Activity {
    public static final String EXTRA_TRACE = "crash_trace";

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        String trace = getIntent().getStringExtra(EXTRA_TRACE);
        if (trace == null || trace.trim().isEmpty()) {
            trace = getSharedPreferences(ButlerApplication.PREFS_NAME, MODE_PRIVATE)
                .getString(ButlerApplication.KEY_LAST_CRASH, "Geen crash-details gevonden.");
        }
        final String finalTrace = trace;

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(Color.parseColor("#0B1020"));
        int pad = dp(16);
        root.setPadding(pad, dp(40), pad, pad);

        TextView title = new TextView(this);
        title.setText("⚠️ Butler Crash Log");
        title.setTextColor(Color.parseColor("#F87171"));
        title.setTextSize(20f);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        root.addView(title);

        TextView subtitle = new TextView(this);
        subtitle.setText("Tik op 'Kopieer' en stuur deze foutmelding door:");
        subtitle.setTextColor(Color.parseColor("#CBD5E1"));
        subtitle.setTextSize(13f);
        subtitle.setPadding(0, dp(6), 0, dp(12));
        root.addView(subtitle);

        LinearLayout btnRow = new LinearLayout(this);
        btnRow.setOrientation(LinearLayout.HORIZONTAL);
        btnRow.setGravity(Gravity.CENTER_VERTICAL);
        btnRow.setPadding(0, 0, 0, dp(12));

        Button copyBtn = new Button(this);
        copyBtn.setText("Kopieer crash-log");
        copyBtn.setOnClickListener(v -> {
            ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
            if (cm != null) {
                cm.setPrimaryClip(ClipData.newPlainText("Butler Crash Log", finalTrace));
                Toast.makeText(this, "Crash-log gekopieerd!", Toast.LENGTH_SHORT).show();
            }
        });
        btnRow.addView(copyBtn);

        Button restartBtn = new Button(this);
        restartBtn.setText("Herstart");
        restartBtn.setOnClickListener(v -> {
            Intent i = new Intent(this, MainActivity.class);
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK);
            startActivity(i);
            finish();
        });
        btnRow.addView(restartBtn);
        root.addView(btnRow);

        ScrollView scroll = new ScrollView(this);
        LinearLayout.LayoutParams scrollParams = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            0,
            1f
        );
        scroll.setLayoutParams(scrollParams);
        scroll.setBackgroundColor(Color.parseColor("#111827"));
        scroll.setPadding(dp(12), dp(12), dp(12), dp(12));

        TextView logView = new TextView(this);
        logView.setText(finalTrace);
        logView.setTextColor(Color.parseColor("#E5E7EB"));
        logView.setTextSize(11f);
        logView.setTypeface(Typeface.MONOSPACE);
        logView.setTextIsSelectable(true);
        scroll.addView(logView);

        root.addView(scroll);
        setContentView(root);
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }
}
