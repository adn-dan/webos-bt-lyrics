#!/bin/sh
# Envoie tv/* sur la TV dans /home/root/btlyrics/src, puis selon l'option :
#   --install    prépare la copie de Sound Share et la monte (jusqu'au redémarrage)
#   --autostart  installe le démarrage auto (/var/lib/webosbrew/init.d/90-btlyrics)
#   --uninstall  démonte, retire le démarrage auto, arrête le démon
# Configuration : fichier .env (voir .env.example).
set -e
cd "$(dirname "$0")"
[ -f .env ] && . ./.env
: "${TV_HOST:?TV_HOST non défini (voir .env.example)}"
TV_USER=${TV_USER:-root}
TV_KEY=${TV_KEY:-$HOME/.ssh/lgtv_ed25519}

SSH="ssh -i $TV_KEY -o BatchMode=yes $TV_USER@$TV_HOST"

tar -C tv -cf - lyrics.js lyrics.css spectrum.js install.sh uninstall.sh 90-btlyrics \
  | $SSH 'mkdir -p /home/root/btlyrics/src && tar -C /home/root/btlyrics/src -xf - && chmod +x /home/root/btlyrics/src/*.sh'
echo "Fichiers copiés dans /home/root/btlyrics/src"

case "$1" in
  --install)   $SSH /home/root/btlyrics/src/install.sh ;;
  --uninstall) $SSH /home/root/btlyrics/src/uninstall.sh ;;
  --autostart) $SSH 'cp /home/root/btlyrics/src/90-btlyrics /var/lib/webosbrew/init.d/90-btlyrics && chmod 755 /var/lib/webosbrew/init.d/90-btlyrics && echo "Démarrage auto installé"' ;;
esac
