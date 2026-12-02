#!/bin/sh
# BT Lyrics : à lancer SUR LA TV (root).
# Copie Sound Share dans /home/root/btlyrics/app, y injecte lyrics.js/lyrics.css,
# puis monte cette copie (mount bind) par-dessus l'appli d'origine.
# Rien n'est écrit dans /usr : le montage disparaît au redémarrage.
set -e

APP_ID=com.webos.app.btspeakerapp
SRC=/usr/palm/applications/$APP_ID
BASE=/home/root/btlyrics
DST=$BASE/app
HERE=$(dirname "$(readlink -f "$0")")

is_mounted() { grep -q " $SRC " /proc/mounts; }

[ -f "$HERE/lyrics.js" ] && [ -f "$HERE/lyrics.css" ] || { echo "lyrics.js/lyrics.css absents de $HERE" >&2; exit 1; }
[ -d "$SRC" ] || { echo "$SRC introuvable" >&2; exit 1; }

# Démon du spectre audio (tv/spectrum.js) : écoute 127.0.0.1 seulement, capture le son
# uniquement quand l'overlay affiche les barres, n'écrit rien. Perdu au redémarrage.
start_spectrum() {
  pkill -f "init.d/90-btlyrics" 2>/dev/null || true   # boucle de relance du démarrage auto
  pkill -f "$BASE/spectrum.js" 2>/dev/null || true
  [ -f "$HERE/spectrum.js" ] || return 0
  cp "$HERE/spectrum.js" "$BASE/spectrum.js.new" && mv "$BASE/spectrum.js.new" "$BASE/spectrum.js"
  nohup node "$BASE/spectrum.js" </dev/null >/dev/null 2>&1 &
}

# Empreinte de la Sound Share d'origine (ces fichiers sont copiés tels quels dans $DST),
# vérifiée par le démarrage auto pour ne rien monter après une mise à jour LG.
save_fingerprint() {
  (cd "$DST" && md5sum appinfo.json main.js snapshot_blob.bin | md5sum) > "$BASE/original.md5"
}

close_app() { luna-send -n 1 -f luna://com.webos.applicationManager/closeByAppId "{\"id\":\"$APP_ID\"}" >/dev/null 2>&1 || true; }

# Déjà monté : le montage pointe sur $DST, il suffit d'y remplacer nos deux fichiers
# (démonter échoue tant que Sound Share tient ses fichiers ouverts).
if is_mounted && grep -q 'lyrics.js' "$DST/index.html" 2>/dev/null; then
  cp "$HERE/lyrics.js" "$DST/lyrics.js.new" && mv "$DST/lyrics.js.new" "$DST/lyrics.js"
  cp "$HERE/lyrics.css" "$DST/lyrics.css.new" && mv "$DST/lyrics.css.new" "$DST/lyrics.css"
  save_fingerprint
  start_spectrum
  close_app
  echo "BT Lyrics mis à jour (montage actif jusqu'au prochain redémarrage)"
  exit 0
fi
is_mounted && { echo "$SRC est déjà monté par autre chose, abandon" >&2; exit 1; }

rm -rf "$DST.tmp"
mkdir -p "$BASE"
cp -a "$SRC" "$DST.tmp"
cp "$HERE/lyrics.js" "$HERE/lyrics.css" "$DST.tmp/"
for f in "$DST.tmp"/index*.html; do
  sed -i 's#</body>#<link rel="stylesheet" href="lyrics.css"><script src="lyrics.js"></script></body>#' "$f"
done
grep -q 'lyrics.js' "$DST.tmp/index.html" || { echo "injection échouée" >&2; rm -rf "$DST.tmp"; exit 1; }
rm -rf "$DST"
mv "$DST.tmp" "$DST"

mount -o bind "$DST" "$SRC"

# Fermer Sound Share si elle tourne, pour qu'elle recharge la version modifiée
save_fingerprint
start_spectrum
close_app
echo "BT Lyrics installé (montage actif jusqu'au prochain redémarrage)"
