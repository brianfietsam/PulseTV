#!/usr/bin/env bash
# Smoke test a deployed PulseTV web app: smoke.sh <site> <firebase-project> <version> <commit>
set -euo pipefail
SITE="${1%/}"; PROJECT="$2"; VERSION="$3"; COMMIT="$4"
get() { curl -fsSL --retry 5 --retry-delay 5 --retry-all-errors -H 'Cache-Control: no-cache' "$SITE$1"; }
fail() { echo "::error::$*"; exit 1; }

page=$(get /) || fail "web app did not load"
grep -q 'id="cloud"' <<<"$page" || fail "web app page is not the PulseTV cloud app"
get /mode.js | grep -q "'cloud'" || fail "web app is not in cloud mode"
get /__/firebase/init.json | grep -q "\"projectId\": *\"$PROJECT\"" || fail "Firebase init.json is not for project $PROJECT"
info=$(get /version.json) || fail "version.json missing"
echo "$info"
grep -q "\"version\": \"$VERSION\"" <<<"$info" || fail "deployed version is not $VERSION"
grep -q "\"commit\": \"$COMMIT\"" <<<"$info" || fail "deployed commit is not $COMMIT"
feed=$(get /downloads/server/latest.yml) || fail "update feed latest.yml missing"
grep -q "^version: $VERSION" <<<"$feed" || fail "update feed does not offer $VERSION"
exe=$(sed -n 's/^path: *//p' <<<"$feed" | tr -d "'\"")
code=$(curl -s -o /dev/null -w '%{http_code}' -I "$SITE/downloads/server/$exe")
[ "$code" = "200" ] || fail "installer $exe not downloadable (HTTP $code)"
# Android TV app (published only when the release had the signing secrets)
if grep -q '"tvApp": {' <<<"$info"; then
  tvfeed=$(get /downloads/android/latest.json) || fail "Android TV update feed latest.json missing"
  apk=$(sed -n 's/.*"file": *"\([^"]*\)".*/\1/p' <<<"$tvfeed")
  [ -n "$apk" ] || fail "Android TV update feed names no APK"
  for f in "$apk" PulseTV-AndroidTV.apk; do
    code=$(curl -s -o /dev/null -w '%{http_code}' -I "$SITE/downloads/android/$f")
    [ "$code" = "200" ] || fail "Android TV app $f not downloadable (HTTP $code)"
  done
  short=$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' "$SITE/tv")
  [[ "$short" =~ ^30[1278]\ .*/downloads/android/PulseTV-AndroidTV\.apk$ ]] || fail "$SITE/tv does not lead to the TV app ($short)"
  echo "Android TV app: $apk, feed and $SITE/tv OK"
else
  echo "Android TV app not part of this release"
fi
for f in app.js remote.js cloud-core.js tv.js vendor/hls.min.js sw.js manifest.webmanifest; do get "/$f" >/dev/null || fail "/$f missing"; done
echo "Smoke test passed: $SITE serves PulseTV $VERSION ($COMMIT), installer $exe"
