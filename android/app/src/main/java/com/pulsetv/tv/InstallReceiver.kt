package com.pulsetv.tv

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.os.Build
import android.util.Log
import android.widget.Toast

/** Result of an update install started by [AppUpdater]. */
class InstallReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != ACTION) return
        val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
        when (status) {
            // Android wants the user to confirm (first update, or Android 11 and older): show its dialog.
            PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                val confirm: Intent? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
                } else {
                    @Suppress("DEPRECATION") intent.getParcelableExtra<Intent>(Intent.EXTRA_INTENT)
                }
                if (confirm != null) {
                    try { context.startActivity(confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
                    catch (e: Exception) { Log.w(AppUpdater.TAG, "cannot show the install confirmation: ${e.message}") }
                }
            }
            PackageInstaller.STATUS_SUCCESS -> Log.i(AppUpdater.TAG, "update installed")
            else -> {
                val msg = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE) ?: "status $status"
                Log.w(AppUpdater.TAG, "update not installed: $msg")
                context.getSharedPreferences("updates", Context.MODE_PRIVATE).edit().putBoolean(AppUpdater.KEY_REOPEN, false).apply()
                if (status != PackageInstaller.STATUS_FAILURE_ABORTED) {
                    Toast.makeText(context, context.getString(R.string.update_failed, msg), Toast.LENGTH_LONG).show()
                }
            }
        }
    }

    companion object { const val ACTION = "com.pulsetv.tv.INSTALL_RESULT" }
}
