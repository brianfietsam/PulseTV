# The web app calls these through window.PulseTVNative.
-keepclassmembers class com.pulsetv.tv.WebBridge {
    @android.webkit.JavascriptInterface <methods>;
}
