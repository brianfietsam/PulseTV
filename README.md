# PrimeTV

Your own DVR for Xtream Codes (or M3U) IPTV, in two parts:

| Part | What it does | Where it runs |
|---|---|---|
| **PrimeTV Server** | Records, downloads, converts and serves the media (ffmpeg); keeps a secure tunnel open so you can reach it from anywhere; **updates itself** from the installer published on the website | A Windows PC (installer, tray app) or any Linux/macOS box (`npm run serve`) |
| **PrimeTV web app** | The whole UI: guide, live TV, recordings, movies & shows, downloads, settings, remote access, updates. Controls the server from any browser, phone or Tesla | **Firebase Hosting** (with Firebase Auth + a Firestore directory), next to the server installer and its update feed |
| **PrimeTV for Android TV** | The web app full screen on a TV, driven with the remote; signs in with only a pairing code; **picks up every web app release by itself** and updates its own APK from the website | Android TV / Google TV / Fire TV (`android/`, install from `<website>/tv`) |

```
 phone / Tesla / laptop                     Firebase (Google Cloud)
 ┌──────────────────────┐   sign in,        ┌──────────────────────────────────────┐
 │ PrimeTV web app      │── find server ───▶│ Hosting: web app, /downloads/server/ │
 │ (https://<project>   │                   │ Auth: Google / email                 │
 │  .web.app)           │                   │ Firestore: server directory (address,│
 └──────────┬───────────┘                   │  version, members), pairing codes    │
            │ API + video, Bearer session   └───────────────▲──────────────────────┘
            ▼  (straight to your PC)                        │ heartbeat, update feed
 ┌──────────────────────────────────────────┐               │
 │ tunnel: Cloudflare quick (default) /     │               │
 │ Cloudflare named / Tailscale Funnel /    │               │
 │ your own reverse proxy                   │               │
 └──────────┬───────────────────────────────┘               │
            ▼                                               │
 ┌──────────────────────────────────────────────────────────┴┐
 │ PrimeTV Server (your PC): record · live HLS · VOD · files │
 └───────────────────────────────────────────────────────────┘
```

Video never goes through Google: the web app talks to your server directly through the tunnel. Firebase only holds a small directory (your server's current tunnel address, version, which accounts are paired) so the web app can find it.

## Quick start
1. **Install the server.** Open the web app, sign in, and download *PrimeTV Server for Windows* on the pairing screen (or run `npm run serve` on Linux/macOS with Node 18+ and ffmpeg).
2. **Set it up on the PC.** The server opens its own window the first time (later: tray icon → *Open on this PC*). Add your playlist under Settings and pick the save folders.
3. **Pair.** On the PC: Settings → *remote access* → *Generate Pairing Code*. In the web app: sign in → enter the code. Done: the server shows up in the web app on every device you sign in on.

Pairing codes are single-use, expire after 15 minutes, and can grant **admin** (full control) or **viewer** (watch and record; no settings, provider links, folder browsing or updates). Admins can remove accounts at any time; their access stops immediately.

## Remote access (tunnels)
A page served over https (the web app) can only call an https address, so the server opens a tunnel. Choose under Settings → remote access → connection:

| Tunnel | Setup | Address |
|---|---|---|
| **Cloudflare quick tunnel** (default) | none: `cloudflared` is downloaded automatically | random `*.trycloudflare.com`, changes on restart; the web app always finds the current one |
| Cloudflare named tunnel | create a tunnel in the Cloudflare dashboard, route a hostname to `http://localhost:8484`, paste the token and the hostname | your own, stable |
| Tailscale Funnel | install Tailscale, sign in, allow Funnel for the PC | `https://<pc>.<tailnet>.ts.net`, stable |
| Tailscale Serve | as above; only devices on your tailnet can connect (the Tesla browser can't) | same |
| Your own reverse proxy | enter its `https://` address | yours |
| None | home network only | |

The server checks every minute that its public address still reaches it and restarts the tunnel if not.

**Security model.** Through a tunnel, nothing works without a session from a paired account (or the web password, if you set one). Sessions are opened through Firestore *grants* that only your account can write and only that server can read, so your Firebase sign-in token is never sent to a server and a rogue server can't reuse it against yours. Provider credentials stay on the server. Details: `server/remote.js`, `firebase/firestore.rules`.

## Updates
- The **Android TV app** loads the web app live, reloads it after a release once nothing is playing, and installs newer APKs from `<website>/downloads/android/latest.json`. Details: **[docs/ANDROID_TV.md](docs/ANDROID_TV.md)**.
- The **Windows server** checks `<website>/downloads/server/latest.yml` every 4 hours, downloads a newer installer in the background and installs it silently **when nothing is recording, about to record (15 min), playing, or shrinking a file**. It restarts on its own. Admins see the status under Settings → updates and can *install now* or turn automatic installs off.
- A **headless server** (`npm run serve`) reports new versions in the same place with a download link.
- The installer on the website is built by the *Release PrimeTV* workflow for that site, so installed servers always update from the site they were downloaded from.

## Features
- Xtream Codes (server/user/pass) or M3U URL; category filter, search, EPG now/next
- **Guide-first layout:** categories in a left rail (Favorites on top), the TV guide on the right with 2-3 hours of program titles per channel. Click a channel to watch; right-click (or tap / long-press) a program to record it once, daily or weekly. Scheduled programs show a red dot. Guide data is the provider's XMLTV feed (~3 days ahead); set a custom guide URL in Settings if your provider has none.
- **Share a channel:** *copy m3u link* (in the player, or a program's menu in the guide) copies that channel's direct provider stream link, which opens in VLC, TiviMate or any IPTV app. **The link contains your provider username and password**: anyone you give it to can use your provider account and its connection limit. Only signed-in users can copy it.
- **Favorites:** star any channel; stored on the PC, so every device sees the same list
- **Look:** Metro-style flat tiles, giant light lowercase headings, one accent color (pick it per device in Settings, plus night/day). Dim by default for a dark car cabin
- Keyboard: `/` search, `Esc` close, Up/Down change channel in the player
- **Show/hide categories** in Settings, under the playlist; applies to Live, Guide and every device
- **Catch-up (rewind TV):** many Xtream providers keep the last 1–7 days of some channels (sports, the big networks). PrimeTV reads which channels have it and for how long. On those channels:
  - **In the guide**, go back with *‹ earlier* or the day picker (*yesterday (catch-up)*…). Ended programmes still in the archive are marked ⟲; tap one to **▶ watch (catch-up)** or **● record from the catch-up archive**. A programme on now offers **⟲ start over**.
  - **In the player**, *⟲ catch-up* opens the channel's archive list (newest first, from the provider's own list plus the guide), each with *watch* and *record*, and an **any time range** picker for anything the guide doesn't cover (e.g. a game that ran long).
  - Catch-up plays converted to H.264/AAC HLS, so it can be paused and sought within what has arrived. Recording from catch-up downloads faster than real time, adds the usual start/stop padding, saves to the recordings folder named after the programme and when it aired, and resumes where it stopped if the provider drops the connection. If the provider's archive ends early, what arrived is kept and the recording says how much.
  - Needs an Xtream Codes playlist (catch-up is the provider's `tv_archive` / `timeshift`); the provider's time zone is read from your account so the right minute is replayed.
- **Record now** (until stopped / 30m–3h) or **schedule** (once, daily, weekly, with start/stop padding)
- Recordings go to a folder **you choose**, transcoded with ffmpeg to H.264/AAC MP4:
  | Preset | Resolution | Approx. size |
  |---|---|---|
  | Small | 480p | ~0.4 GB/hour |
  | Balanced (default) | 720p | ~0.9 GB/hour |
  | High | 1080p | ~2 GB/hour |
  | Original | no re-encode (.mkv) | source size |
- Fragmented MP4: playable while recording, survives crashes; auto-reconnect and resume on stream drops
- Optional GPU encoding (NVENC / QSV / AMF) auto-detected
- **Movies & TV shows (Xtream VOD):** browse the provider's movie and series catalogs with search, category filter and sorting. Download a movie, a single episode, a whole season, or an entire show; files are saved as the provider sends them (unless you turn on shrinking) as `Movies/Title (Year).ext` in your **Download folder** and `Show/Season 01/Show - S01E02 - Title.ext` in your **TV show folder** (Plex/Jellyfin friendly). Click a movie to see its info (plot, cast, director, running time, trailer link; fuller with a TMDB key) before watching or downloading it.
- **TV shows like Sonarr:** open a show and tap **＋ monitor** to have its episodes downloaded as soon as your provider has them. Choose what to monitor, as in Sonarr's *Add Series*: *all episodes*, *future episodes* (new ones only), *missing episodes*, *existing episodes*, *recent episodes* (last 90 days and new), *pilot episode*, *first season*, *latest season* or *none*, plus *monitor new seasons* and *specials*. Turn single seasons or episodes on or off with ◆ / ◇. Seasons are listed newest first with the dates they aired (from the provider, or TMDB when the provider has none). Each episode shows its air date and whether it's downloaded, queued, downloading, missing or unmonitored. **TV shows → My shows** lists every monitored show with its counts; PrimeTV checks the provider every few hours (Settings) or when you press *check provider now* / *search*. An episode you delete isn't downloaded again (Sonarr's *unmonitor deleted episodes*; can be turned off).
- **Watching shows:** your position in every episode and movie is saved on the PC, so any device resumes where you stopped. Watched episodes get a ✓ (tap ○/✓ to change it), the show offers *resume*, *next* or *play S1E1*, and the next episode starts by itself 8 seconds after one ends (cancel shows during the countdown). Episodes you've downloaded play from the PC and don't use a provider connection.
- **Discover TV shows:** TV shows → *Discover* lists the shows on your provider that are trending, popular, airing now, getting new episodes or newly premiered (TMDB popularity and air dates; needs the TMDB key). Each show has its trending rank, rating, network and latest / next episode. Filter by *trending this week*, *airing now*, *new episodes (30 days)*, *new series* or *most popular*, and sort by popularity, trending rank, latest episode, rating or what your provider updated most recently. Open a show to play, monitor or download it.
- **Netflix-style home (movies and TV shows → *Home*, the default tab):** a featured title with its backdrop, then rows of posters you scroll sideways: *Continue watching* (shared by every device, with progress; TV resumes at the episode you were on; **✕** under a poster takes it out, and its position is kept on its own page), *Top 10 this week* (ranked), *Popular*, *New on your provider*, *New releases* / *New episodes this week*, *Critically acclaimed* and genre rows (Action, Comedy, Thrillers, Dramas, Sci-fi, Family, Animation, Horror, Crime, Documentaries...). Rows come from TMDB's trending, popular, top-rated and genre lists, limited to titles your provider carries (matched by TMDB id, then title and year; 1080p copies preferred over 4K). Without a TMDB key the home shows your newest additions and biggest categories. *Browse all* is the full catalog with search, category filter and sorting.
- **American and mainstream only (Settings → movies & tv shows):**
  - *Show movies and tv shows from*: **the United States only** (default), US plus the UK, Canada, Australia, Ireland and New Zealand, or everywhere. Where a title comes from is read from the provider's naming (country / language tags such as `FR -`, `|IN|`, `[DE]`, `Movies - IT`, and category names such as *HINDI MOVIES*, *LATINO*, *K-Drama*, *Anime*) and from TMDB's production / origin countries once known. New categories the provider adds later are filtered automatically.
  - *Mainstream filter*: **well-known titles only** (default; at least 300 TMDB votes for a movie, 150 for a show, or any show on a US network, cable or streaming channel now or in the last two years), only the biggest hits (3,000 / 1,000), or everything. Titles are checked against TMDB in the background (the library shows "checking N more…" while it works) and the result is cached on disk for a month. Needs the TMDB key; without one nothing is hidden for being obscure.
  - The *categories* panel on *Browse all* marks each category *American*, *UK / CA / AU* or *not American* and has a one-tap **hide non-American** button that hides every category named for another country or language.
- **Parental controls (Settings → parental controls):** choose a maturity level — *Little kids* (G, TV-Y, TV-G), *Older kids* (up to PG, TV-Y7, TV-PG), *Teens* (up to PG-13, TV-14) or *Adults* — and a 4-8 digit PIN. Every device is then locked: movies and shows above the level, unrated titles (unless you allow them), and adult categories and live channels are hidden everywhere (home, browse, search, discovery, release lists, the guide) and **refused by the server** if opened or played directly; downloads and monitoring need the PIN. Tap **🔒 kids** at the top and enter the PIN to unlock that device for a few hours (you choose how long); **🔓 lock** locks it again, and *lock every device now* re-locks all of them. Changing or turning off parental controls needs the PIN; wrong PINs lock the PIN prompt for a while. Forgot the PIN? *forgot PIN* in Settings clears it, but only on the server PC itself. Ratings are US certifications from TMDB (MPAA for movies, TV Parental Guidelines for shows), so parental controls need the TMDB key. Recordings of live TV are not rated and stay available.
- **Show / hide VOD categories:** the *categories* button on the movies and TV shows pages lets you untick provider categories you don't want (other languages, adult, kids...). Hidden categories are left out of browsing, search and discovery; movies and TV are set separately.
- **Separate TV folder:** Settings → tv shows → *TV show download folder* (blank = `<Download folder>\TV Shows`), with *season folders* on/off and the episode file name format (`Show - S01E02 - Title`, `Show - S01E02` or `S01E02 - Title`). Episodes you already have are still recognized after you change these.
- **Kids folders:** when you download or monitor a movie or show, PrimeTV looks up who it is for (US age rating and genres from TMDB, or your provider's category name when TMDB doesn't know it) and suggests *Kids* or not under **save in**; tap the other one to change it. Kids titles are saved in `<Download folder>\Kids Movies` and `<Download folder>\Kids TV Shows` (change them in Settings → kids). A monitored show can be switched at any time: new episodes go to the new folder, episodes you have stay where they are and are not downloaded again. A watchlist movie can be switched until its download starts. Suggested as kids: TV-Y and TV-Y7; G and TV-G family, kids or animated titles; PG family movies; never PG-13 / TV-14 and up.
- **Download queue:** the Downloads tab shows progress, cancel, retry, play and delete, including watchlist downloads. The queue is saved to disk, so closing or restarting the app keeps it and interrupted transfers resume. Leftover `.part` files are listed under *unfinished downloads*, where you can resume or delete them. Free space on the download drive is shown at the top.
- **Replace a bad copy:** open a downloaded movie (or find it under Downloads) and tap **replace** to see every copy your provider has, with its category and, when the provider tells, picture size and bitrate. Pick one; the old file is deleted once the new one has arrived completely, and continue watching goes on with the new copy. *Keep the original quality* skips shrinking for that download. **Delete download** just removes the file.
- **Smaller files (optional):** Settings → movies & tv shows → *Downloaded file size* → *Shrink to about 5 GB*. Each larger download is re-encoded after it arrives to an H.264/AAC MP4 (1080p at most, HDR converted to SDR, up to 3 audio tracks, text subtitles kept; picture subtitles are dropped), one at a time. The original is replaced only after the new file checks out, so the drive needs room for both while it runs. A GPU encoder (NVENC / QSV / AMF, chosen under Settings → encoding) is much faster than the CPU. Files you already have get a *shrink* button.
- **Smaller TV episodes:** episodes rarely reach a size limit made for movies, so they have sizes that go by running time: *High* (1080p, about 2 GB an hour), *Medium* (720p, 1 GB an hour) and *Small* (480p, 0.5 GB an hour). Pick one for a show under **file size** on its page (used for its downloads, and for new episodes when it's monitored) or for all shows in Settings → tv shows → *Episode file size*. Episodes that arrive small enough are left alone. For what is already on disk, use *make downloaded episodes smaller* on the show's page (all or one season) or **Downloads → make files smaller** (all TV shows, all movies, everything, or one show); it says how much space that frees before you start, and *stop shrinking* ends it. Encoding runs at low priority, one file at a time; originals are deleted only after the smaller copy checks out. While files are being shrunk the server doesn't install updates by itself.
- **Box office sort:** movies can be sorted by how much they made in theaters (worldwide gross, from TMDB). Needs a free TMDB API key in Settings; numbers are looked up in the background and cached on disk. Movies TMDB does not know sort last.
- **Discover movies:** Movies → *Discover* works like the TV one: *everything hot*, *trending this week*, *most popular* and *new movies* list what your provider has, with trending rank, rating and dates (needs a free [TMDB](https://www.themoviedb.org/settings/api) API key, set in Settings → movies & tv shows). Three more filters follow release dates and also list movies your provider doesn't have yet, marked *not on your provider yet*: *In theaters*, *Streaming soon* (digital releases from the last 30 days to the next 90) and *Coming to theaters* (major releases, next ~6 months). If the studio hasn't announced a streaming date, an estimate (~45 days after theaters) is shown and marked *est.*
- **Big releases only:** those three release lists show **big studios and major franchises only** by default. Settings → movies & tv shows can also let in smaller US studios (Lionsgate, A24, Focus...) or everything. Movies that aren't out yet have no votes, and TMDB has no distributor or "indie" field, so the filter reads each movie's production companies, countries, language, budget and franchise (`server/releasefilter.js`). The line above the list says how many were left out, with *show all*. Monitored movies and search results are never filtered.
- **Monitored movies:** open a movie your provider doesn't have and tap **＋ monitor**. PrimeTV checks your Xtream provider's movie library every few hours (configurable) and downloads the movie as soon as it appears, to `<Download folder>\Movies` by default (so they also appear in the Downloads tab). **Movies → My movies** lists them with their state and finds any movie to monitor. CAM/telesync copies are skipped; a 1080p copy is preferred over 4K; interrupted downloads resume. Downloaded MP4s play in the web player. Needs an Xtream Codes playlist (M3U playlists don't expose a movie library).
- **Adult categories** (*18+ | …*, *XXX*) are left out of the movies and TV shows home, browse all, search and discover, and are never looked up on TMDB. Pick the category in the *Browse all* dropdown to see one. A search says how many matches it left out.
- **Several copies of one movie** (4K, alternate cuts) show as one poster in *Browse all*; the regular 1080p copy is preferred. Search and single categories list every copy.
- Web player: live TV is restreamed as H.264/AAC HLS (Tesla-compatible); recordings play with seeking
- Provider credentials stay on the PC; the web UI only sees them when an admin copies a channel's provider link
- Closing the window hides to tray so recordings and remote access keep running; the server starts with Windows

## Develop
Needs Node 18+ and ffmpeg (auto-detected from PATH or `C:\ffmpeg\bin`; or set the path in Settings).

```bash
npm install
npm start             # Windows server app (Electron tray) in development
npm run serve         # headless server (PRIMETV_DATA, PORT, PRIMETV_WEBSITE)
npm test              # end-to-end: recording/playback + remote access (mock Xtream, TMDB, Firebase)
npm run test:ui       # builds the web app and drives it in Chromium (needs Playwright)
npm run build:web     # web app for Firebase Hosting -> dist-web/ (+ dist-android/ if present)
cd android && ./gradlew testDebugUnitTest assembleDebug   # Android TV app (JDK 17 + Android SDK), see docs/ANDROID_TV.md
npm run dist          # Windows installer + update feed -> dist/ (set PRIMETV_WEBSITE first)
cd firebase && npm ci && npm run test:rules   # Firestore security rules on the emulator (needs Java)
```

Deployment (one Firebase project, manual releases with GitHub Actions): **[docs/DEPLOY.md](docs/DEPLOY.md)**.

## On your home network
The server still serves the same UI itself at `http://<PC-IP>:8484/` (no sign-in needed on the LAN unless you set a web password), and the Windows app opens it in its own window.

### Install it as an app
The web app is a PWA: on the Firebase address (https) use **Settings → install app**, or the browser menu → *Install app*; on iPhone/iPad, Safari → **Share → Add to Home Screen**.

- Tesla only plays video while parked. Pick a lower *Live stream quality* (480p/720p) on cellular.

## Version
The server's version, git commit, environment (Production for released builds) and build date are shown in **Settings → About**, with the web app's version (from `/version.json`) and, on a TV, the Android TV app's version. The TV app has its own version in `android/version.properties`. `npm run dist` stamps the commit, build date, environment and website into the installer.

## Brand
The logo is a flat hairline TV on the wall showing a program guide (teal = on now), with **PrimeTV** set in Inter: *Prime* light, *TV* semibold. Every version lives in `assets/brand/` (SVG sources, PNGs in `assets/brand/png/`):

| File | Use |
|---|---|
| `primetv-logo*.svg` | primary logo: the TV with PrimeTV under it (`-light` for light grounds, `-white` / `-black` one colour, `-on-black` with its ground) |
| `primetv-horizontal*.svg` | TV beside the name, for headers and banners |
| `primetv-wordmark*.svg` | the name only |
| `primetv-mark*.svg` | the TV only; `-small` is a heavier 2-row cut for small sizes |
| `primetv-app-icon*.svg` | square icons on the black ground (`-rounded`, `-maskable`, `-small`) |
| `primetv-icon-16.svg` | pixel-drawn 16 px icon (favicon, tray) |

They feed the app icons: `public/icons/*`, `public/favicon.ico`, `assets/icon.png` (window), `assets/icon.ico` (installer and .exe), `assets/tray.png` (+ `@2x`). To change the logo, edit `scripts/brand/build-brand.py` and run it (`pip install fonttools uharfbuzz pillow`, Playwright with Chromium, Inter installed or `INTER_DIR` set).

### Renamed from PulseTV and LuxxeTV
The app was called LuxxeTV before 2.4.0 and PulseTV from 2.4.0 to 2.6.x; it is PrimeTV from 2.7.0. A few internal names keep an old spelling so upgrades carry on without a reinstall:
- the Windows app id `com.luxxetv.dvr` (the update installs over the old version) and the data folder `%APPDATA%\luxxetv`;
- existing `Videos\PulseTV` / `Videos\LuxxeTV` folders, and headless `<home>/PulseTV` / `<home>/LuxxeTV` data folders;
- `PULSETV_*` and `LUXXETV_*` environment settings and repository variables (now `PRIMETV_*`; the old names still work, `PRIMETV_*` wins);
- the Android TV package `com.pulsetv.tv`, its web bridge `window.PulseTVNative` and user-agent token `PulseTV-AndroidTV/` (changing them would stop installed TVs from updating);
- the parental-controls headers `X-Luxxe-Unlock` / `X-Pulse-Unlock`.

After the update the server re-registers *Start with Windows* for the renamed `PrimeTV Server.exe`. The Firebase project id and the GitHub repository name are not changed by the app; rename those yourself if you want.

## Notes
- Config/schedules live in `%APPDATA%\luxxetv` (the folder keeps its name from before the PulseTV and PrimeTV renames, so upgrades keep their settings; `remote.json` holds the server's cloud identity and paired accounts). Live HLS temp files are in the system temp folder and deleted 30 s after you stop watching.
- Your provider may limit simultaneous connections: recording + watching = 2 connections. Watching or recording from catch-up uses one too.
- Only record content you have the right to record.
