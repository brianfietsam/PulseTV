# The web app calls these through window.LuxxeTVNative.
-keepclassmembers class com.luxxetv.tv.WebBridge {
    @android.webkit.JavascriptInterface <methods>;
}
