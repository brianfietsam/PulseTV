package com.luxxetv.tv

import android.annotation.SuppressLint
import android.annotation.TargetApi
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.util.Log
import android.view.KeyEvent
import android.view.View
import android.view.WindowManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.TextView
import android.widget.Toast

/**
 * LuxxeTV on Android TV: the LuxxeTV web app (Firebase Hosting) in a full-screen WebView.
 * The web app is loaded live, so every web release reaches the TV without a new APK
 * (public/tv.js also reloads it after a release, once nothing is playing).
 * The APK itself updates from the same website: see [AppUpdater].
 */
class MainActivity : Activity() {

    private lateinit var web: WebView
    private lateinit var offline: View
    private lateinit var fullscreen: FrameLayout
    private var customView: View? = null
    private var customCallback: WebChromeClient.CustomViewCallback? = null
    private var lastBack = 0L
    private var mainFrameFailed = false
    lateinit var updater: AppUpdater
        private set

    private val site: Uri = Uri.parse(BuildConfig.WEB_URL)

    @SuppressLint("SetJavaScriptEnabled", "JavascriptInterface")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        web = findViewById(R.id.web)
        offline = findViewById(R.id.offline)
        fullscreen = findViewById(R.id.fullscreen)
        findViewById<Button>(R.id.retry).setOnClickListener { retry() }

        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true                       // localStorage: chosen server, session, preferences
            databaseEnabled = true                         // IndexedDB: Firebase sign-in survives restarts
            mediaPlaybackRequiresUserGesture = false       // channels start playing on Enter
            cacheMode = WebSettings.LOAD_DEFAULT           // the site sends no-cache for html/js/css: always fresh
            setSupportZoom(false)
            builtInZoomControls = false
            displayZoomControls = false
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            // The web app switches to TV mode (D-pad navigation, pairing-code sign-in) on this.
            userAgentString = "$userAgentString LuxxeTV-AndroidTV/${BuildConfig.VERSION_NAME}"
        }
        web.addJavascriptInterface(WebBridge(this), "LuxxeTVNative")
        web.webViewClient = Client()
        web.webChromeClient = Chrome()

        updater = AppUpdater(this)
        if (savedInstanceState == null || web.restoreState(savedInstanceState) == null) web.loadUrl(BuildConfig.WEB_URL + "/")
        web.requestFocus()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        web.saveState(outState)
    }

    override fun onResume() {
        super.onResume()
        web.onResume()
        web.resumeTimers()
        updater.onForeground()
    }

    override fun onPause() {
        updater.onBackground()
        web.onPause()
        super.onPause()
    }

    override fun onDestroy() {
        updater.close()
        web.removeJavascriptInterface("LuxxeTVNative")
        web.destroy()
        super.onDestroy()
    }

    // ---------------- keys ----------------

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        val code = event.keyCode
        if (code == KeyEvent.KEYCODE_BACK || code == KeyEvent.KEYCODE_ESCAPE) {
            if (event.action == KeyEvent.ACTION_UP && !event.isCanceled) onBack()
            return true
        }
        // Media and channel keys go to the web app as key names it understands (public/tv.js).
        val key = when (code) {
            KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE, KeyEvent.KEYCODE_HEADSETHOOK -> "MediaPlayPause"
            KeyEvent.KEYCODE_MEDIA_PLAY -> "MediaPlay"
            KeyEvent.KEYCODE_MEDIA_PAUSE -> "MediaPause"
            KeyEvent.KEYCODE_MEDIA_STOP -> "MediaStop"
            KeyEvent.KEYCODE_MEDIA_FAST_FORWARD -> "MediaFastForward"
            KeyEvent.KEYCODE_MEDIA_REWIND -> "MediaRewind"
            KeyEvent.KEYCODE_CHANNEL_UP, KeyEvent.KEYCODE_MEDIA_PREVIOUS -> "ChannelUp"
            KeyEvent.KEYCODE_CHANNEL_DOWN, KeyEvent.KEYCODE_MEDIA_NEXT -> "ChannelDown"
            else -> null
        }
        if (key != null && customView == null && offline.visibility != View.VISIBLE) {
            if (event.action == KeyEvent.ACTION_DOWN) {
                web.evaluateJavascript("dispatchEvent(new KeyboardEvent('keydown',{key:'$key',bubbles:true,cancelable:true}))", null)
            }
            return true
        }
        return super.dispatchKeyEvent(event)
    }

    private fun onBack() {
        if (customView != null) { exitFullscreen(); return }
        if (offline.visibility == View.VISIBLE) { finish(); return }
        // Let the web app close its player, dialog or menu first; it answers false when nothing was open.
        web.evaluateJavascript("(function(){try{return typeof TvMode!=='undefined'&&!!TvMode.back()}catch(e){return false}})()") { handled ->
            if (handled == "true") return@evaluateJavascript
            if (web.canGoBack()) { web.goBack(); return@evaluateJavascript }
            val now = SystemClock.elapsedRealtime()
            if (now - lastBack < 2500) finish()
            else { lastBack = now; Toast.makeText(this, R.string.press_back_again, Toast.LENGTH_SHORT).show() }
        }
    }

    // ---------------- playing state ----------------

    fun onPlayingChanged(playing: Boolean) {
        if (playing) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        updater.playing = playing
    }

    // ---------------- offline screen ----------------

    private fun showOffline(detail: String?) {
        offline.visibility = View.VISIBLE
        findViewById<TextView>(R.id.offlineDetail).text =
            getString(R.string.offline_body) + if (detail.isNullOrBlank()) "" else "\n($detail)"
        findViewById<Button>(R.id.retry).requestFocus()
    }

    private fun retry() {
        mainFrameFailed = false
        offline.visibility = View.GONE
        web.requestFocus()
        if (web.url.isNullOrBlank() || web.url == "about:blank") web.loadUrl(BuildConfig.WEB_URL + "/") else web.reload()
    }

    private fun sameSite(u: Uri): Boolean =
        u.scheme == "https" && u.host.equals(site.host, ignoreCase = true) && u.port == site.port

    private inner class Client : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            if (!request.isForMainFrame || sameSite(request.url)) return false
            // Only the LuxxeTV website runs inside the app (it alone sees window.LuxxeTVNative).
            try { startActivity(Intent(Intent.ACTION_VIEW, request.url).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
            catch (e: ActivityNotFoundException) { Toast.makeText(this@MainActivity, R.string.leaving_site, Toast.LENGTH_SHORT).show() }
            return true
        }

        override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) { mainFrameFailed = false }

        override fun onPageFinished(view: WebView, url: String?) {
            if (!mainFrameFailed) offline.visibility = View.GONE
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (!request.isForMainFrame) return
            mainFrameFailed = true
            showOffline(error.description?.toString())
        }

        override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, response: WebResourceResponse) {
            if (request.isForMainFrame && response.statusCode >= 500) {
                mainFrameFailed = true
                showOffline("HTTP ${response.statusCode}")
            }
        }

        // The WebView's renderer crashed or was killed for memory: start over instead of crashing the app.
        @TargetApi(Build.VERSION_CODES.O)
        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            Log.w(TAG, "web renderer gone (crash=${detail.didCrash()})")
            recreate()
            return true
        }
    }

    private inner class Chrome : WebChromeClient() {
        // HTML5 full-screen video.
        override fun onShowCustomView(view: View, callback: WebChromeClient.CustomViewCallback) {
            if (customView != null) { callback.onCustomViewHidden(); return }
            customView = view
            customCallback = callback
            fullscreen.addView(view, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
            fullscreen.visibility = View.VISIBLE
            view.requestFocus()
        }

        override fun onHideCustomView() { exitFullscreen() }

        // No grey "play" placeholder over videos that have not started yet.
        override fun getDefaultVideoPoster(): Bitmap = Bitmap.createBitmap(1, 1, Bitmap.Config.ARGB_8888)
    }

    private fun exitFullscreen() {
        val v = customView ?: return
        fullscreen.removeView(v)
        fullscreen.visibility = View.GONE
        customView = null
        customCallback?.onCustomViewHidden()
        customCallback = null
        web.requestFocus()
    }

    companion object { const val TAG = "LuxxeTV" }
}
