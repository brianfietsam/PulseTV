package com.pulsetv.tv

import org.json.JSONObject
import java.io.File
import java.io.InputStream
import java.security.MessageDigest

/**
 * The TV app's update feed, <website>/downloads/android/latest.json, written by scripts/android-feed.js:
 * { "versionName": "1.0.1", "versionCode": 10001, "file": "PulseTV-AndroidTV-1.0.1.apk", "sha256": "…", "bytes": 1234 }
 * Pure logic, so it is unit-tested on the JVM (app/src/test).
 */
object UpdateFeed {
    const val PATH = "/downloads/android/latest.json"
    const val MAX_FEED_BYTES = 64 * 1024
    const val MAX_APK_BYTES = 200L * 1024 * 1024

    private val FILE_RE = Regex("^[A-Za-z0-9._-]{1,100}\\.apk$")
    private val SHA_RE = Regex("^[0-9a-f]{64}$")

    data class Entry(
        val versionName: String,
        val versionCode: Int,
        val file: String,
        val sha256: String,
        val bytes: Long,
    )

    class BadFeed(message: String) : Exception(message)

    /** Parses and validates the feed; anything unexpected is refused rather than guessed at. */
    fun parse(json: String): Entry {
        val o = try { JSONObject(json) } catch (e: Exception) { throw BadFeed("update feed is not JSON") }
        val file = o.optString("file", "")
        val sha = o.optString("sha256", "").lowercase()
        val code = o.optInt("versionCode", 0)
        val name = o.optString("versionName", "")
        val bytes = o.optLong("bytes", 0L)
        if (!FILE_RE.matches(file) || file.contains("..")) throw BadFeed("update feed names a bad file: $file")
        if (!SHA_RE.matches(sha)) throw BadFeed("update feed has no valid sha256")
        if (code <= 0) throw BadFeed("update feed has no versionCode")
        if (name.isBlank() || name.length > 40) throw BadFeed("update feed has no versionName")
        if (bytes <= 0 || bytes > MAX_APK_BYTES) throw BadFeed("update feed has a bad size: $bytes")
        return Entry(name, code, file, sha, bytes)
    }

    fun isNewer(entry: Entry, installedVersionCode: Int): Boolean = entry.versionCode > installedVersionCode

    fun feedUrl(website: String): String = website.trimEnd('/') + PATH

    fun apkUrl(website: String, entry: Entry): String = website.trimEnd('/') + "/downloads/android/" + entry.file

    fun sha256(input: InputStream): String {
        val md = MessageDigest.getInstance("SHA-256")
        val buf = ByteArray(64 * 1024)
        input.use { while (true) { val n = it.read(buf); if (n < 0) break; md.update(buf, 0, n) } }
        return md.digest().joinToString("") { "%02x".format(it) }
    }

    fun sha256(file: File): String = sha256(file.inputStream())

    /** A downloaded file is usable only if it is exactly what the feed describes. */
    fun matches(file: File, entry: Entry): Boolean =
        file.isFile && file.length() == entry.bytes && sha256(file) == entry.sha256
}
