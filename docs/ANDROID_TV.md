# LuxxeTV on Android TV

The Android TV app (`android/`) runs the LuxxeTV web app full screen on a TV and is driven with the remote. It works on Android TV, Google TV (Chromecast, Shield, Sony, TCL...) and Fire TV, and installs on phones and tablets too.

## How updates reach the TV
There are two parts, and both update on their own:

| Part | What changes it | How the TV gets it |
|---|---|---|
| **The web app** (guide, player, settings: almost everything) | a *Release LuxxeTV* run | The app loads it live from the website, so the next launch shows the new version. While the app is open, it checks `/version.json` every 10 minutes (and when you come back to it) and **reloads itself when nothing is playing**. It then shows "LuxxeTV updated to X". |
| **The TV app itself** (the APK shell: remote keys, Back, video, updater) | a *Release LuxxeTV* run after `versionName` in `android/version.properties` went up | 20 s after start and every 6 h, the app reads `<site>/downloads/android/latest.json` and downloads a newer APK in the background. It checks the size, SHA-256, package name, version and signing key. Once nothing is playing it asks *Install now / Later*. On Android 12 and newer, later updates install without Android's own confirmation. |

Most changes are web app changes, and they need nothing on the TV. Bump `android/version.properties` only when something under `android/` changes (PATCH for fixes, MINOR for features).

## Install on a TV (first time)
1. On the TV, install **Downloader** (by AFTVnews) from the Play Store / Amazon Appstore.
2. Allow Downloader to install apps when it asks (Settings → Apps → Security & restrictions → Unknown sources → Downloader).
3. In Downloader, enter **`<your site>/tv`** (for example `luxxetv-b537e.web.app/tv`) and install.
4. Open **LuxxeTV** from the home screen (it has its own banner in the Apps row).

The first time the app updates itself, Android asks you to allow *LuxxeTV* to install apps. The app's dialog opens that setting for you. Allow it once.

## Sign in on the TV
Google sign-in does not work inside an app's web view (Google blocks it), so the TV offers **use a pairing code**:
1. On the PC: LuxxeTV → settings → remote access → **Generate Pairing Code** (choose *viewer* or *admin*).
2. On the TV: **use a pairing code** → type the code with the remote → **pair**.

The TV then appears under the PC's *paired accounts* with the TV's name (from the TV's settings → Device name). You can remove it there at any time, and its access stops at once. Signing in with a LuxxeTV email and password also works on the TV.

The TV signs in anonymously to Firebase (Authentication → Anonymous must be enabled, which LuxxeTV servers already need). Being signed in gives the TV nothing by itself: it can only reach a server that accepted its pairing code. See `firebase/firestore.rules`.

## Using the remote
| Key | Does |
|---|---|
| D-pad | moves between channels, programs, buttons (the focused one has a blue ring) |
| OK / Enter | watch a channel, open a program's record menu, press a button |
| Back | closes the player / dialog / menu, then returns to the guide, then press twice to leave |
| Up / Down in the player | previous / next channel (also Channel +/- and ⏮ / ⏭) |
| Play/Pause | pause and resume |
| ⏪ / ⏩ | 10 s back / 30 s forward (recordings, movies) |

The screen stays on while video plays.

## One-time setup: the signing key (owner)
Android installs an update only if it is signed with the **same key** as the installed app. The release workflow signs the APK with a key from GitHub secrets. Create it once and keep a copy somewhere safe: if you lose it, every TV has to uninstall and reinstall the app.

```bash
keytool -genkeypair -v -keystore luxxetv-release.jks -alias luxxetv \
  -keyalg RSA -keysize 4096 -validity 10000 -storetype PKCS12 \
  -dname "CN=LuxxeTV"
base64 -w0 luxxetv-release.jks > luxxetv-release.jks.b64     # macOS: base64 -i luxxetv-release.jks
```

GitHub → *Settings → Secrets and variables → Actions → New repository secret*:

| Secret | Value |
|---|---|
| `ANDROID_KEYSTORE_BASE64` | contents of `luxxetv-release.jks.b64` |
| `ANDROID_KEYSTORE_PASSWORD` | the password you chose |
| `ANDROID_KEY_ALIAS` | `luxxetv` |
| `ANDROID_KEY_PASSWORD` | optional; same as the keystore password for PKCS12 |

Then run *Release LuxxeTV*. The run summary lists the TV app version and the `<site>/tv` link. Without these secrets a release still deploys the web app and the server installer, but publishes no TV app (the workflow shows a warning).

## What gets published
```
<site>/tv                                   → redirect to the newest APK
<site>/downloads/android/LuxxeTV-TV.apk     newest APK, fixed name (for Downloader)
<site>/downloads/android/LuxxeTV-TV-X.Y.Z.apk
<site>/downloads/android/latest.json        update feed: versionName, versionCode, file, sha256, bytes
<site>/version.json                         … "tvApp": { versionName, versionCode }
```

## Develop
```bash
cd android
./gradlew testDebugUnitTest lintDebug assembleDebug     # needs JDK 17 and the Android SDK (ANDROID_HOME)
adb connect <tv-ip> && adb install -r app/build/outputs/apk/debug/app-debug.apk
```
- The debug build is *LuxxeTV (dev)*, package `com.luxxetv.tv.debug`. It installs next to the released app and never updates itself.
- It opens `https://luxxetv-b537e.web.app` unless you build with `LUXXETV_WEBSITE=https://…` (or `-PluxxetvWebsite=…`).
- Try TV mode in a desktop browser with `<site>/?tv=1` (arrow keys = D-pad, Esc = Back); `?tv=0` turns it off.
- Debug builds allow `chrome://inspect` on the TV's web view.
- CI (`.github/workflows/ci.yml`, job *Android TV app*) runs the unit tests and lint, builds both variants, checks the APK's manifest, and keeps the debug APK as a workflow artifact for 14 days.
