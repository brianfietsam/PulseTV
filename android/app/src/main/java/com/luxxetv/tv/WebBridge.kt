package com.luxxetv.tv

import android.os.Build
import android.provider.Settings
import android.webkit.JavascriptInterface

/**
 * window.LuxxeTVNative in the web app (public/tv.js). Deliberately small: it only reveals the TV's
 * name and the app version, and lets the page say whether video is playing.
 */
class WebBridge(private val activity: MainActivity) {

    /** The TV's name as set in its settings ("Living Room TV"); shown on the server's paired accounts list. */
    @JavascriptInterface
    fun deviceName(): String {
        val name = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N_MR1) {
            try { Settings.Global.getString(activity.contentResolver, Settings.Global.DEVICE_NAME) } catch (e: Exception) { null }
        } else null
        return (name?.takeIf { it.isNotBlank() } ?: "${Build.MANUFACTURER} ${Build.MODEL}").trim().take(60)
    }

    @JavascriptInterface
    fun appVersion(): String = BuildConfig.VERSION_NAME

    /** Keeps the screen on while video plays, and holds app updates until it stops. */
    @JavascriptInterface
    fun setPlaying(playing: Boolean) {
        activity.runOnUiThread { activity.onPlayingChanged(playing) }
    }
}
