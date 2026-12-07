package com.luxxetv.tv

import android.app.AlertDialog
import android.app.PendingIntent
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageInstaller
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.util.Log
import android.widget.Toast
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/**
 * Keeps the APK up to date from the LuxxeTV website (the same site the web app comes from):
 *  1. reads <site>/downloads/android/latest.json shortly after start, then every 6 hours while open;
 *  2. downloads a newer APK in the background and checks its size, SHA-256, package name, version
 *     and signing key (Android refuses a different key anyway);
 *  3. once nothing is playing, offers to install it; installing uses a PackageInstaller session,
 *     which on Android 12+ needs no extra confirmation after the first update.
 * The web app does not need any of this: it is loaded live from the site.
 */
class AppUpdater(private val activity: MainActivity) {

    @Volatile var playing = false
        set(value) { field = value; if (!value) main.post { offer() } }

    private val main = Handler(Looper.getMainLooper())
    private val io: ExecutorService = Executors.newSingleThreadExecutor()
    private val prefs = activity.getSharedPreferences("updates", Context.MODE_PRIVATE)
    private val dir = File(activity.cacheDir, "updates")
    private val enabled = BuildConfig.SELF_UPDATE

    private var foreground = false
    @Volatile private var checking = false
    private var ready: Pair<UpdateFeed.Entry, File>? = null
    private var offeredThisSession = false
    private var dialog: AlertDialog? = null

    private val checkTask = Runnable { check() }

    fun onForeground() {
        foreground = true
        if (!enabled) return
        val since = System.currentTimeMillis() - prefs.getLong(KEY_LAST_CHECK, 0)
        main.removeCallbacks(checkTask)
        main.postDelayed(checkTask, if (since >= CHECK_EVERY_MS) FIRST_CHECK_DELAY_MS else CHECK_EVERY_MS - since)
        offer()
    }

    fun onBackground() {
        foreground = false
        main.removeCallbacks(checkTask)
        if (dialog != null) offeredThisSession = false   // left before answering: ask again on return
        dialog?.dismiss()
        dialog = null
    }

    fun close() {
        main.removeCallbacksAndMessages(null)
        io.shutdownNow()
    }

    private fun check() {
        if (checking) return
        checking = true
        io.execute {
            try {
                prefs.edit().putLong(KEY_LAST_CHECK, System.currentTimeMillis()).apply()
                val entry = UpdateFeed.parse(fetchText(UpdateFeed.feedUrl(BuildConfig.WEB_URL)))
                if (!UpdateFeed.isNewer(entry, BuildConfig.VERSION_CODE)) {
                    cleanup(null)
                    Log.i(TAG, "up to date (${BuildConfig.VERSION_NAME}; site has ${entry.versionName})")
                    return@execute
                }
                val apk = File(dir, entry.file)
                if (!UpdateFeed.matches(apk, entry)) download(entry, apk)
                verifyPackage(apk, entry)
                cleanup(apk)
                Log.i(TAG, "update ${entry.versionName} downloaded and verified")
                main.post { ready = entry to apk; offer() }
            } catch (e: Exception) {
                Log.w(TAG, "update check failed: ${e.message}")
            } finally {
                checking = false
                main.post { if (foreground) { main.removeCallbacks(checkTask); main.postDelayed(checkTask, CHECK_EVERY_MS) } }
            }
        }
    }

    private fun open(url: String): HttpURLConnection =
        (URL(url).openConnection() as HttpURLConnection).apply {
            connectTimeout = 15_000
            readTimeout = 30_000
            useCaches = false
            instanceFollowRedirects = true
            setRequestProperty("Cache-Control", "no-cache")
            setRequestProperty("User-Agent", "LuxxeTV-AndroidTV/${BuildConfig.VERSION_NAME}")
        }

    private fun fetchText(url: String): String {
        val c = open(url)
        try {
            if (c.responseCode != 200) throw IOException("$url answered ${c.responseCode}")
            val bytes = c.inputStream.use { it.readNBytesCompat(UpdateFeed.MAX_FEED_BYTES + 1) }
            if (bytes.size > UpdateFeed.MAX_FEED_BYTES) throw IOException("update feed too large")
            return String(bytes, Charsets.UTF_8)
        } finally { c.disconnect() }
    }

    private fun download(entry: UpdateFeed.Entry, apk: File) {
        dir.mkdirs()
        val part = File(dir, entry.file + ".part")
        val c = open(UpdateFeed.apkUrl(BuildConfig.WEB_URL, entry))
        try {
            if (c.responseCode != 200) throw IOException("APK download answered ${c.responseCode}")
            var total = 0L
            c.inputStream.use { input ->
                part.outputStream().use { out ->
                    val buf = ByteArray(64 * 1024)
                    while (true) {
                        val n = input.read(buf)
                        if (n < 0) break
                        total += n
                        if (total > entry.bytes) throw IOException("APK larger than the feed says")
                        out.write(buf, 0, n)
                    }
                }
            }
        } finally { c.disconnect() }
        if (!UpdateFeed.matches(part, entry)) { part.delete(); throw IOException("downloaded APK does not match the feed (size or SHA-256)") }
        if (!part.renameTo(apk)) throw IOException("could not save the APK")
    }

    @Suppress("DEPRECATION")
    private fun verifyPackage(apk: File, entry: UpdateFeed.Entry) {
        val pm = activity.packageManager
        val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) PackageManager.GET_SIGNING_CERTIFICATES else PackageManager.GET_SIGNATURES
        val archive = pm.getPackageArchiveInfo(apk.path, flags) ?: run { apk.delete(); throw IOException("downloaded file is not an APK") }
        if (archive.packageName != activity.packageName) { apk.delete(); throw IOException("APK is for ${archive.packageName}") }
        if (versionCodeOf(archive) != entry.versionCode.toLong()) { apk.delete(); throw IOException("APK version does not match the feed") }
        val mine = signers(pm.getPackageInfo(activity.packageName, flags))
        val theirs = signers(archive)
        // Older Android versions may not read an archive's certificates; the installer still refuses a different key.
        if (mine.isNotEmpty() && theirs.isNotEmpty() && mine != theirs) { apk.delete(); throw IOException("APK is signed with a different key") }
    }

    @Suppress("DEPRECATION")
    private fun signers(p: PackageInfo): Set<String> =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            p.signingInfo?.let { si -> (if (si.hasMultipleSigners()) si.apkContentsSigners else si.signingCertificateHistory)?.map { it.toCharsString() }?.toSet() } ?: emptySet()
        } else {
            p.signatures?.map { it.toCharsString() }?.toSet() ?: emptySet()
        }

    @Suppress("DEPRECATION")
    private fun versionCodeOf(p: PackageInfo): Long =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) p.longVersionCode else p.versionCode.toLong()

    private fun cleanup(keep: File?) {
        dir.listFiles()?.forEach { if (it != keep) it.delete() }
    }

    // ---------------- install ----------------

    /** Offers the downloaded update, only while LuxxeTV is on screen and nothing is playing. */
    private fun offer() {
        val (entry, apk) = ready ?: return
        if (!foreground || playing || offeredThisSession || dialog != null || activity.isFinishing) return
        offeredThisSession = true
        dialog = AlertDialog.Builder(activity, android.R.style.Theme_DeviceDefault_Dialog_Alert)
            .setTitle(R.string.update_title)
            .setMessage(activity.getString(R.string.update_body, entry.versionName, BuildConfig.VERSION_NAME))
            .setPositiveButton(R.string.update_now) { _, _ -> install(apk) }
            .setNegativeButton(R.string.update_later, null)    // asked again the next time LuxxeTV opens
            .setOnDismissListener { dialog = null }
            .show()
        dialog?.getButton(AlertDialog.BUTTON_POSITIVE)?.requestFocus()
    }

    private fun install(apk: File) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !activity.packageManager.canRequestPackageInstalls()) {
            askInstallPermission()
            return
        }
        Toast.makeText(activity, R.string.updating, Toast.LENGTH_LONG).show()
        io.execute {
            try {
                val installer = activity.packageManager.packageInstaller
                val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
                    setAppPackageName(activity.packageName)
                    setSize(apk.length())
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
                }
                val id = installer.createSession(params)
                installer.openSession(id).use { session ->
                    session.openWrite("base.apk", 0, apk.length()).use { out ->
                        apk.inputStream().use { it.copyTo(out) }
                        session.fsync(out)
                    }
                    val flags = PendingIntent.FLAG_UPDATE_CURRENT or (if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0)
                    val pi = PendingIntent.getBroadcast(activity, id, Intent(activity, InstallReceiver::class.java).setAction(InstallReceiver.ACTION), flags)
                    prefs.edit().putBoolean(KEY_REOPEN, true).apply()
                    session.commit(pi.intentSender)
                }
            } catch (e: Exception) {
                Log.w(TAG, "install failed: ${e.message}")
                main.post { Toast.makeText(activity, activity.getString(R.string.update_failed, e.message ?: "error"), Toast.LENGTH_LONG).show() }
            }
        }
    }

    private fun askInstallPermission() {
        dialog = AlertDialog.Builder(activity, android.R.style.Theme_DeviceDefault_Dialog_Alert)
            .setTitle(R.string.update_permission_title)
            .setMessage(R.string.update_permission_body)
            .setPositiveButton(R.string.update_open_settings) { _, _ ->
                offeredThisSession = false   // offer again when the user comes back from settings
                val pkg = Uri.parse("package:" + activity.packageName)
                val intents = listOf(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, pkg), Intent(Settings.ACTION_SECURITY_SETTINGS), Intent(Settings.ACTION_SETTINGS))
                for (i in intents) {
                    try { activity.startActivity(i); break } catch (e: ActivityNotFoundException) { /* next */ }
                }
            }
            .setNegativeButton(R.string.update_later, null)
            .setOnDismissListener { dialog = null }
            .show()
    }

    companion object {
        const val TAG = "LuxxeTV.update"
        const val KEY_LAST_CHECK = "lastCheck"
        const val KEY_REOPEN = "reopenAfterUpdate"
        const val FIRST_CHECK_DELAY_MS = 20_000L
        const val CHECK_EVERY_MS = 6 * 60 * 60 * 1000L
    }
}

/** InputStream.readNBytes is Java 11 / Android 13+: a small version for older TVs. */
private fun java.io.InputStream.readNBytesCompat(max: Int): ByteArray {
    val out = java.io.ByteArrayOutputStream()
    val buf = ByteArray(8192)
    while (out.size() < max) {
        val n = read(buf, 0, minOf(buf.size, max - out.size()))
        if (n < 0) break
        out.write(buf, 0, n)
    }
    return out.toByteArray()
}
