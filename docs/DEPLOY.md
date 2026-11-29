# Deploying LuxxeTV

Everything ships through GitHub Actions to two Firebase projects:

| Workflow | When | What |
|---|---|---|
| **CI** | every pull request | server tests, remote-access tests, the web app in Chromium, Firestore rules on the emulator, a Windows installer build |
| **Deploy LuxxeTV > Dev** | every push to `main` | CI → builds the Windows installer twice (Development and Production flavours of the same commit) → deploys the web app, the Development installer/update feed and the Firestore rules to the **Development** project → smoke test |
| **Promote LuxxeTV > Prod** | manually (type `PROMOTE`) | takes the Production build of a successful Development run (nothing is rebuilt) → deploys it to the **Production** project → smoke test |

Installed servers update themselves from the site they belong to: Development servers from the Development site, Production servers from Production.

## One-time setup

### 1. Firebase projects
Create two projects in the [Firebase console](https://console.firebase.google.com/), e.g. `luxxetv-dev` and `luxxetv`. In each:

1. **Hosting:** *Build → Hosting → Get started* (the default site `https://<project>.web.app` is used).
2. **Firestore:** *Build → Firestore Database → Create database* (production mode, any region). The deploy uploads the rules in `firebase/firestore.rules`.
3. **Authentication:** *Build → Authentication → Get started → Sign-in method*, enable:
   - **Google** (people)
   - **Email/Password** (people, optional)
   - **Anonymous** (required: every LuxxeTV server signs in anonymously; its account id is its server id)
4. *Authentication → Settings → Authorised domains*: `<project>.web.app` and `<project>.firebaseapp.com` are there by default; add a custom domain if you use one.
5. Optional, recommended: let Firestore delete expired pairing codes and grants on its own:
   ```bash
   gcloud firestore fields ttls update expiresAt --collection-group=pairing --enable-ttl --project <project>
   gcloud firestore fields ttls update expiresAt --collection-group=grants  --enable-ttl --project <project>
   ```

The free **Spark** plan is enough: there are no Cloud Functions. The installer (~100 MB) counts toward Hosting storage and each server update downloads it once (Spark: 10 GB storage, 360 MB/day transfer; with many servers, use Blaze).

### 2. Service accounts for GitHub Actions
For each project: Google Cloud console → *IAM & Admin → Service accounts → Create*, grant **Firebase Hosting Admin**, **Firebase Rules Admin**, **Cloud Datastore Index Admin** and **Service Usage Consumer** (or simply **Firebase Admin**), then *Keys → Add key → JSON*.

### 3. GitHub repository settings
*Settings → Secrets and variables → Actions*:

| Kind | Name | Value |
|---|---|---|
| Variable | `FIREBASE_PROJECT_DEV` | e.g. `luxxetv-dev` |
| Secret | `FIREBASE_SERVICE_ACCOUNT_DEV` | the Development JSON key |
| Variable | `FIREBASE_PROJECT_PROD` | e.g. `luxxetv` |
| Secret | `FIREBASE_SERVICE_ACCOUNT_PROD` | the Production JSON key |
| Variable (optional) | `LUXXETV_WEBSITE_DEV` / `LUXXETV_WEBSITE_PROD` | a custom domain, if the site is not `https://<project>.web.app` |

*Settings → Environments*: add required reviewers to **production** for an approval step before every release.

Until these are set, "Deploy LuxxeTV > Dev" still tests and builds, and shows a warning instead of deploying.

## Releasing
1. Bump `version` in `package.json` (PATCH fixes, MINOR features, MAJOR breaking changes) in the pull request.
2. Merge to `main` → **Deploy LuxxeTV > Dev** deploys it to Development. Development servers update within ~4 hours (or *Settings → updates → check now*).
3. Validate on the Development site.
4. Actions → **Promote LuxxeTV > Prod** → *Run workflow*: leave *run id* blank for the latest successful Development run (or paste one), type `PROMOTE`.

Each run's summary lists the version, commit, web app address and installer link.

## What gets deployed
```
dist-web/                       (scripts/build-web.js)
  index.html, app.js, ...       the web app (public/), switched to cloud mode by mode.js
  vendor/hls.min.js
  version.json                  version, commit, build date, environment
  downloads/server/
    LuxxeTV-Server-Setup-X.Y.Z.exe(.blockmap)
    latest.yml                  update feed read by installed servers (electron-updater)
firebase/firestore.rules        directory security rules
```

## Code signing (recommended)
The installer is not code-signed, so Windows SmartScreen warns on first install ("More info → Run anyway"). Updates install silently either way. To sign, add a certificate and set electron-builder's `CSC_LINK` / `CSC_KEY_PASSWORD` secrets on the installer job.

## Local web app against a real Firebase project
```bash
npm run build:web
cd firebase && npx firebase-tools serve --only hosting --project <project>   # serves dist-web with /__/firebase/init.json
```
Point a server at it with `LUXXETV_WEBSITE=https://<project>.web.app npm run serve`.
