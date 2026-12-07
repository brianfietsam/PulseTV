package com.luxxetv.tv

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log

/**
 * Android closes LuxxeTV while it replaces the APK. If the update was started from the app,
 * open it again (Android may not allow this from the background on newer versions; then the
 * user opens LuxxeTV from the home screen as usual, already updated).
 */
class UpdatedReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_MY_PACKAGE_REPLACED) return
        val prefs = context.getSharedPreferences("updates", Context.MODE_PRIVATE)
        if (!prefs.getBoolean(AppUpdater.KEY_REOPEN, false)) return
        prefs.edit().putBoolean(AppUpdater.KEY_REOPEN, false).apply()
        Log.i(AppUpdater.TAG, "updated to ${BuildConfig.VERSION_NAME}")
        try {
            context.startActivity(Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (e: Exception) {
            Log.w(AppUpdater.TAG, "could not reopen after the update: ${e.message}")
        }
    }
}
