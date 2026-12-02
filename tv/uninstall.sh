#!/bin/sh
# BT Lyrics : à lancer SUR LA TV (root). Démonte la copie et rend l'appli d'origine.
APP_ID=com.webos.app.btspeakerapp
SRC=/usr/palm/applications/$APP_ID

rm -f /var/lib/webosbrew/init.d/90-btlyrics
pkill -f init.d/90-btlyrics 2>/dev/null
pkill -f /home/root/btlyrics/spectrum.js 2>/dev/null
# Fermer Sound Share d'abord, sinon le dossier monté est occupé
luna-send -n 1 -f luna://com.webos.applicationManager/closeByAppId "{\"id\":\"$APP_ID\"}" >/dev/null 2>&1 || true
n=0
while grep -q " $SRC " /proc/mounts; do
  umount "$SRC" 2>/dev/null && continue
  n=$((n+1)); [ $n -ge 10 ] && { echo "Démontage impossible (appli occupée) : réessayer, ou redémarrer la TV" >&2; exit 1; }
  sleep 1
done
echo "Sound Share d'origine restaurée"
