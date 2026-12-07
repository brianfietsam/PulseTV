# Deploying PulseTV

PulseTV uses **one Firebase project**. Nothing deploys automatically: pushes only test and build.

| Workflow | When | What |
|---|---|---|
| **CI** | every pull request and every push to `main` | server tests, remote-access tests, the web app in Chromium, Firestore rules on the emulator, a Windows installer build. Deploys nothing. |
| **Release PulseTV** | manually (type `RELEASE`) | runs CI again on the chosen branch → builds the Windows server installer and the signed Android TV app → builds the web app with both and their update feeds → deploys Hosting + Firestore rules → smoke-tests the live site |

After a release, installed servers find the new `latest.yml` on the site and update themselves when idle (within ~4 hours, or right away with *Settings → updates → check now*). Android TV apps reload the new web app by themselves once nothing is playing (within ~10 minutes, or at the next launch), and install a newer APK when `android/version.properties` went up ([ANDROID_TV.md](ANDROID_TV.md)).

## One-time setup

### 1. Firebase project
Create a project in the [Firebase console](https://console.firebase.google.com/), e.g. `pulsetv`:

1. **Hosting:** *Build → Hosting → Get started*. The default site `https://<project>.web.app` is used.
2. **Firestore:** *Build → Firestore Database → Create database* (production mode, any region). Each release uploads the rules in `firebase/firestore.rules`.
3. **Authentication:** *Build → Authentication → Get started → Sign-in method*, and enable:
   - **Google** (for people)
   - **Email/Password** (for people, optional)
   - **Anonymous** (required: each PulseTV server signs in anonymously, and its account id is its server id)
4. *Authentication → Settings → Authorised domains*: `<project>.web.app` and `<project>.firebaseapp.com` are there by default. Add your custom domain if you use one.
5. Optional, recommended: let Firestore delete expired pairing codes and grants on its own.
   ```bash
   gcloud firestore fields ttls update expiresAt --collection-group=pairing --enable-ttl --project <project>
   gcloud firestore fields ttls update expiresAt --collection-group=grants  --enable-ttl --project <project>
   ```

The free **Spark** plan is enough, because there are no Cloud Functions. The installer (~100 MB) counts toward Hosting storage, and each server downloads it once per update. Spark allows 10 GB of storage and 360 MB/day of transfer, so with many servers, use Blaze.

### 2. Service account for GitHub Actions
In the Google Cloud console, go to *IAM & Admin → Service accounts → Create*:

1. Grant these roles: **Firebase Hosting Admin**, **Firebase Rules Admin**, **Cloud Datastore Index Admin** and **Service Usage Consumer** (or just **Firebase Admin**).
2. Create a key: *Keys → Add key → JSON*.

### 3. GitHub repository settings
Go to *Settings → Secrets and variables → Actions*:

| Kind | Name | Value |
|---|---|---|
| Variable | `FIREBASE_PROJECT` | e.g. `pulsetv` |
| Secret | `FIREBASE_SERVICE_ACCOUNT` | the JSON key |
| Variable (optional) | `PULSETV_WEBSITE` | a custom domain, if the site is not `https://<project>.web.app` |
| Secrets (for the Android TV app) | `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` (+ optional `ANDROID_KEY_PASSWORD`) | the app's signing key, see [ANDROID_TV.md](ANDROID_TV.md#one-time-setup-the-signing-key-owner). Without them a release publishes no TV app. |

Optional: under *Settings → Environments → production*, add required reviewers. A release then waits for approval before it deploys.

## Releasing
1. In the pull request, bump `version` in `package.json`:
   - PATCH for fixes
   - MINOR for features
   - MAJOR for breaking changes

   If the Android TV app itself changed (`android/`), also bump `versionName` in `android/version.properties`; that is what makes installed TVs update.
2. Merge to `main`. CI runs; nothing is deployed.
3. To release, go to Actions → **Release PulseTV** → *Run workflow*:
   - Under *Use workflow from*, choose `main`.
   - Type `RELEASE`.

The run summary lists the version, commit, web app address and installer link. Once the live site passes its smoke test, the run also publishes a **GitHub Release** `vX.Y.Z` (tagged at the released commit) with the Windows installer and, when signed, the Android TV APK attached.

## What gets deployed
```
dist-web/                       (scripts/build-web.js)
  index.html, app.js, ...       the web app (public/), switched to cloud mode by mode.js
  vendor/hls.min.js
  version.json                  version, commit, build date, environment
  downloads/server/
    PulseTV-Server-Setup-X.Y.Z.exe(.blockmap)
    latest.yml                  update feed read by installed servers (electron-updater)
  downloads/android/            (scripts/android-feed.js; <site>/tv redirects here)
    PulseTV-AndroidTV-X.Y.Z.apk, PulseTV-AndroidTV.apk
    latest.json                 update feed read by installed TV apps
firebase/firestore.rules        directory security rules
```

## Custom domain
1. Put the domain's DNS on Cloudflare (or any DNS host).
2. Actions → **Connect custom domain** → *Run workflow* with the domain (e.g. `primetv.party`). It adds the domain and `www.` (a redirect) to Firebase Hosting, allows Google sign-in there, and lists the DNS records Firebase wants in the run summary.
3. Create those records. On Cloudflare set them to **DNS only** (grey cloud): Firebase issues the HTTPS certificate itself and has to see the traffic.
4. Run **Connect custom domain** again until every domain shows `HOST_ACTIVE` and `CERT_ACTIVE` (usually minutes, up to a day).
5. Set the repository variable `PULSETV_WEBSITE` to `https://<domain>` and run **Release PulseTV**. Installed servers update from the old address (it serves the same files), then trust the new one and use it for pairing links. The `<project>.web.app` address keeps working.

## Code signing (recommended)
The installer is not code-signed, so Windows SmartScreen warns on the first install ("More info → Run anyway"). Updates install silently either way. To sign the installer, add a certificate and set electron-builder's `CSC_LINK` / `CSC_KEY_PASSWORD` secrets on the installer job.

## Trying the web app locally against the real project
```bash
npm run build:web
cd firebase && npx firebase-tools serve --only hosting --project <project>   # serves dist-web with /__/firebase/init.json
```
To point a server at the live site, run `PULSETV_WEBSITE=https://<project>.web.app npm run serve`.
