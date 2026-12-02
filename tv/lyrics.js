/*
 * BT Lyrics : surcouche injectée dans l'appli Sound Share (com.webos.app.btspeakerapp)
 * des TV LG webOS. Affiche la pochette et les paroles synchronisées du morceau
 * reçu en Bluetooth.
 *
 * Sources :
 *   - infos et position : luna://com.webos.service.btaudiosnk (getMediaInfo, getPlayStatus, getState)
 *   - paroles : LRCLIB (https://lrclib.net)
 *   - pochette : iTunes Search API, puis Deezer en secours (JSONP, pas de CORS)
 *
 * Cible : Chromium 68 (webOS 5). Pas d'optional chaining, pas de `??`.
 *
 *   - spectre audio : démon local tv/spectrum.js (http://127.0.0.1:47321, Server-Sent Events)
 *
 * Télécommande : gauche/droite = choisir un bouton (précédent, lecture/pause, suivant,
 * éteindre l'écran, anti-veille, quitter), OK = l'activer, haut/bas = décalage des paroles
 * (+/- 100 ms), touches média = lecture/pause/précédent/suivant, Retour = quitter.
 * Écran éteint : n'importe quelle touche le rallume. Boutons masqués après 15 s sans appui
 * (anti-marquage OLED) : la première flèche ou OK les fait seulement réapparaître.
 */
(function (root) {
  'use strict';

  var SVC = 'luna://com.webos.service.btaudiosnk/';
  var LRCLIB = 'https://lrclib.net/api/';
  var OFFSET_KEY = 'btlyrics.offsetMs';
  var OFFSET_STEP = 100;
  var AWAKE_KEY = 'btlyrics.keepAwake';
  var TVPOWER = 'luna://com.webos.service.tvpower/power/';
  var NOP = 'luna://com.webos.service.nop/';
  var CLIENT = 'btlyrics';

  /* ---------- fonctions pures (testées sous Node) ---------- */

  // Parse un texte LRC en [{t: ms, text}] trié. Gère plusieurs horodatages par ligne.
  function parseLRC(lrc) {
    var out = [];
    if (!lrc) return out;
    var re = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
    lrc.split(/\r?\n/).forEach(function (line) {
      var times = [];
      var m;
      re.lastIndex = 0;
      var last = 0;
      while ((m = re.exec(line)) !== null) {
        if (m.index !== last) break; // horodatages uniquement en tête de ligne
        var frac = m[3] ? parseInt((m[3] + '00').slice(0, 3), 10) : 0;
        times.push(parseInt(m[1], 10) * 60000 + parseInt(m[2], 10) * 1000 + frac);
        last = re.lastIndex;
      }
      if (!times.length) return;
      var text = line.slice(last).trim();
      times.forEach(function (t) { out.push({ t: t, text: text }); });
    });
    out.sort(function (a, b) { return a.t - b.t; });
    return out;
  }

  // Index de la ligne active pour une position (ms), -1 avant la première ligne.
  function findLine(lines, posMs) {
    var lo = 0, hi = lines.length - 1, ans = -1;
    while (lo <= hi) {
      var mid = (lo + hi) >> 1;
      if (lines[mid].t <= posMs) { ans = mid; lo = mid + 1; } else { hi = mid - 1; }
    }
    return ans;
  }

  // Retire les suffixes qui gênent la recherche : "(feat. X)", "- Remastered 2011", etc.
  function cleanTitle(s) {
    return String(s || '')
      .replace(/\s*[([][^)\]]*(feat\.?|ft\.?|with|remaster|live|version|edit|mono|stereo)[^)\]]*[)\]]/ig, '')
      .replace(/\s+-\s+.*(remaster|live|version|edit|mix|mono|stereo).*$/i, '')
      .trim();
  }

  function norm(s) {
    return String(s || '').toLowerCase()
      .normalize('NFD').replace(/[̀-ͯ]/g, '')
      .replace(/[^a-z0-9]+/g, ' ').trim();
  }

  // Empreinte des paroles : leurs premières lignes non vides, normalisées.
  function lyricsKey(r) {
    if (r.instrumental) return 'instrumental';
    var txt = r.plainLyrics || String(r.syncedLyrics || '').replace(/\[[^\]]*\]/g, '');
    return txt.split('\n').map(norm).filter(Boolean).slice(0, 3).join('/');
  }

  // Choisit le meilleur résultat LRCLIB. La base est collaborative et certaines fiches portent les
  // paroles d'une autre chanson : parmi les versions de durée compatible, on garde les paroles
  // les plus fréquentes (vote), l'album exact ne servant qu'à départager. Puis synchronisé
  // d'abord, durée la plus proche.
  function pickLyrics(results, durationSec, album) {
    if (!results || !results.length) return null;
    var wantAlbum = norm(album);
    var scored = results.map(function (r) {
      var dd = durationSec ? Math.abs((r.duration || 0) - durationSec) : 0;
      return { r: r, synced: !!r.syncedLyrics, dd: dd, key: lyricsKey(r) };
    }).filter(function (x) { return (!durationSec || x.dd <= 8) && x.key; });
    if (!scored.length) return null;
    var votes = {};
    scored.forEach(function (x) {
      votes[x.key] = (votes[x.key] || 0) + 1 + (wantAlbum && norm(x.r.albumName) === wantAlbum ? 0.5 : 0);
    });
    scored.sort(function (a, b) {
      if (votes[a.key] !== votes[b.key]) return votes[b.key] - votes[a.key];
      if (a.synced !== b.synced) return a.synced ? -1 : 1;
      return a.dd - b.dd;
    });
    return scored[0].r;
  }

  // 2 = même artiste, 1 = artiste inclus (featuring, duo), 0 = autre artiste
  function scoreArtist(found, wanted) {
    var a = norm(found), b = norm(wanted);
    if (!b) return 1;
    if (a === b) return 2;
    return (a.indexOf(b) >= 0 || b.indexOf(a) >= 0) ? 1 : 0;
  }

  // Meilleur résultat iTunes : artiste exact, puis album (ou titre) identique.
  function pickCover(results, track, entity) {
    var best = null, bestScore = 0;
    (results || []).forEach(function (r) {
      if (!r.artworkUrl100) return;
      var sa = scoreArtist(r.artistName, track.artist);
      if (!sa) return;
      var name = entity === 'album' ? r.collectionName : r.trackName;
      var want = entity === 'album' ? track.album : track.title;
      var n1 = norm(cleanTitle(name)), n2 = norm(cleanTitle(want));
      var sn = n1 === n2 ? 3 : (n1 && n2 && (n1.indexOf(n2) >= 0 || n2.indexOf(n1) >= 0) ? 1 : 0);
      if (!sn) return; // un autre album ou titre de l'artiste n'est pas la bonne pochette
      var s = sa * 2 + sn;
      if (s > bestScore) { best = r; bestScore = s; }
    });
    return best;
  }

  /* ---------- langues ---------- */

  // Textes de l'interface. Langue choisie d'après la langue de la TV, anglais par défaut.
  var I18N = {
    en: { waiting: 'Waiting for playback…', searching: 'Searching for lyrics…', instrumental: 'Instrumental',
      notFound: 'Lyrics not found', offline: 'Lyrics unavailable (network)', pause: 'Pause', play: 'Play',
      prev: 'Previous', next: 'Next', disconnected: 'Bluetooth disconnected',
      screen: 'Turn off the screen (press any key to turn it back on)',
      awakeOn: 'Standby blocked during playback', awakeOff: 'Standby allowed',
      awakeOnToast: 'Standby blocked: the TV stays on during playback', quit: 'Quit', offset: 'Lyrics offset' },
    fr: { waiting: 'En attente de lecture…', searching: 'Recherche des paroles…', instrumental: 'Instrumental',
      notFound: 'Paroles introuvables', offline: 'Paroles indisponibles (réseau)', pause: 'Pause', play: 'Lecture',
      prev: 'Précédent', next: 'Suivant', disconnected: 'Bluetooth déconnecté',
      screen: 'Éteindre l\'écran (n\'importe quelle touche pour rallumer)',
      awakeOn: 'Anti-veille activé pendant la lecture', awakeOff: 'Anti-veille désactivé',
      awakeOnToast: 'Anti-veille activé : la TV reste allumée pendant la lecture', quit: 'Quitter', offset: 'Décalage des paroles' },
    de: { waiting: 'Warte auf Wiedergabe…', searching: 'Suche Songtext…', instrumental: 'Instrumental',
      notFound: 'Kein Songtext gefunden', offline: 'Songtext nicht verfügbar (Netzwerk)', pause: 'Pause', play: 'Wiedergabe',
      prev: 'Zurück', next: 'Weiter', disconnected: 'Bluetooth getrennt',
      screen: 'Bildschirm ausschalten (beliebige Taste zum Einschalten)',
      awakeOn: 'Standby während der Wiedergabe gesperrt', awakeOff: 'Standby erlaubt',
      awakeOnToast: 'Standby gesperrt: der Fernseher bleibt während der Wiedergabe an', quit: 'Beenden', offset: 'Textversatz' },
    es: { waiting: 'Esperando reproducción…', searching: 'Buscando la letra…', instrumental: 'Instrumental',
      notFound: 'Letra no encontrada', offline: 'Letra no disponible (red)', pause: 'Pausa', play: 'Reproducir',
      prev: 'Anterior', next: 'Siguiente', disconnected: 'Bluetooth desconectado',
      screen: 'Apagar la pantalla (cualquier tecla para encenderla)',
      awakeOn: 'Reposo bloqueado durante la reproducción', awakeOff: 'Reposo permitido',
      awakeOnToast: 'Reposo bloqueado: la TV sigue encendida durante la reproducción', quit: 'Salir', offset: 'Desfase de la letra' },
    it: { waiting: 'In attesa di riproduzione…', searching: 'Ricerca del testo…', instrumental: 'Strumentale',
      notFound: 'Testo non trovato', offline: 'Testo non disponibile (rete)', pause: 'Pausa', play: 'Riproduci',
      prev: 'Precedente', next: 'Successivo', disconnected: 'Bluetooth disconnesso',
      screen: 'Spegni lo schermo (premi un tasto qualsiasi per riaccenderlo)',
      awakeOn: 'Standby bloccato durante la riproduzione', awakeOff: 'Standby consentito',
      awakeOnToast: 'Standby bloccato: la TV resta accesa durante la riproduzione', quit: 'Esci', offset: 'Ritardo del testo' },
    pt: { waiting: 'A aguardar reprodução…', searching: 'A procurar a letra…', instrumental: 'Instrumental',
      notFound: 'Letra não encontrada', offline: 'Letra indisponível (rede)', pause: 'Pausa', play: 'Reproduzir',
      prev: 'Anterior', next: 'Seguinte', disconnected: 'Bluetooth desligado',
      screen: 'Desligar o ecrã (qualquer tecla para voltar a ligar)',
      awakeOn: 'Suspensão bloqueada durante a reprodução', awakeOff: 'Suspensão permitida',
      awakeOnToast: 'Suspensão bloqueada: a TV fica ligada durante a reprodução', quit: 'Sair', offset: 'Desfasamento da letra' },
    nl: { waiting: 'Wachten op afspelen…', searching: 'Songtekst zoeken…', instrumental: 'Instrumentaal',
      notFound: 'Songtekst niet gevonden', offline: 'Songtekst niet beschikbaar (netwerk)', pause: 'Pauze', play: 'Afspelen',
      prev: 'Vorige', next: 'Volgende', disconnected: 'Bluetooth verbroken',
      screen: 'Scherm uitzetten (druk op een toets om het weer aan te zetten)',
      awakeOn: 'Stand-by geblokkeerd tijdens afspelen', awakeOff: 'Stand-by toegestaan',
      awakeOnToast: 'Stand-by geblokkeerd: de tv blijft aan tijdens het afspelen', quit: 'Afsluiten', offset: 'Tekstverschuiving' }
  };

  // Accepte "fr-FR", "fr_FR", "zh-Hans-CN", "de"... Renvoie la langue (anglais si non traduite) et le pays.
  function pickLocale(candidates) {
    for (var i = 0; i < candidates.length; i++) {
      var m = /^([a-z]{2,3})(?:[-_](?:[A-Za-z]{4}[-_])?([A-Z]{2}))?$/.exec(String(candidates[i] || '').trim());
      if (m) return { lang: I18N[m[1]] ? m[1] : 'en', country: m[2] || '' };
    }
    return { lang: 'en', country: '' };
  }

  // 83000 -> "1:23", 3723000 -> "1:02:03"
  function fmtTime(ms) {
    var t = Math.max(0, Math.floor((ms || 0) / 1000));
    var h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, sec = t % 60;
    return (h ? h + ':' + (m < 10 ? '0' : '') : '') + m + ':' + (sec < 10 ? '0' : '') + sec;
  }

  var core = { pickLocale: pickLocale, fmtTime: fmtTime, I18N: I18N, parseLRC: parseLRC, findLine: findLine, cleanTitle: cleanTitle, norm: norm, pickLyrics: pickLyrics, pickCover: pickCover };
  if (typeof module !== 'undefined' && module.exports) { module.exports = core; }
  if (typeof document === 'undefined') return; // Node : pas d'interface

  // Langue de la TV : PalmSystem.locale (webOS), sinon le fichier index.<locale>.html chargé, sinon le navigateur.
  // ?lang=xx dans l'URL force une langue (aperçu de développement).
  var LOCALE = (function () {
    var c = [];
    try { var q = /[?&]lang=([^&]+)/.exec(root.location.search); if (q) c.push(decodeURIComponent(q[1])); } catch (e) { /* ignore */ }
    try { if (root.PalmSystem) c.push(root.PalmSystem.locale); } catch (e) { /* ignore */ }
    var f = /index\.([^./]+)\.html/.exec(root.location ? root.location.pathname : '');
    if (f) c.push(f[1]);
    c.push(document.documentElement.lang, root.navigator && root.navigator.language);
    return pickLocale(c);
  })();
  var T = I18N[LOCALE.lang];

  /* ---------- réseau ---------- */

  function qs(o) {
    return Object.keys(o).filter(function (k) { return o[k] !== undefined && o[k] !== ''; })
      .map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(o[k]); }).join('&');
  }

  function getJSON(url, timeoutMs) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      xhr.open('GET', url);
      xhr.timeout = timeoutMs || 10000;
      xhr.onload = function () {
        if (xhr.status === 404) return resolve(null);
        if (xhr.status < 200 || xhr.status >= 300) return reject(new Error('HTTP ' + xhr.status));
        try { resolve(JSON.parse(xhr.responseText)); } catch (e) { reject(e); }
      };
      xhr.onerror = function () { reject(new Error('réseau')); };
      xhr.ontimeout = function () { reject(new Error('délai dépassé')); };
      xhr.send();
    });
  }

  var jsonpSeq = 0;
  function jsonp(url, cbParam, timeoutMs) {
    return new Promise(function (resolve, reject) {
      var name = '__btlyrics_cb' + (++jsonpSeq);
      var s = document.createElement('script');
      var timer = setTimeout(function () { done(); reject(new Error('délai dépassé')); }, timeoutMs || 8000);
      function done() {
        clearTimeout(timer);
        try { delete root[name]; } catch (e) { root[name] = undefined; }
        if (s.parentNode) s.parentNode.removeChild(s);
      }
      root[name] = function (data) { done(); resolve(data); };
      s.onerror = function () { done(); reject(new Error('jsonp')); };
      s.src = url + (url.indexOf('?') < 0 ? '?' : '&') + (cbParam || 'callback') + '=' + name;
      document.head.appendChild(s);
    });
  }

  // Recherche d'abord (toutes les versions, pour le vote), puis la fiche exacte en secours.
  function fetchLyrics(track) {
    var dur = track.duration ? Math.round(track.duration / 1000) : undefined;
    return getJSON(LRCLIB + 'search?' + qs({ track_name: cleanTitle(track.title), artist_name: track.artist }))
      .catch(function () { return null; })
      .then(function (list) {
        var r = pickLyrics(list, dur, track.album);
        if (r) return r;
        return getJSON(LRCLIB + 'get?' + qs({
          artist_name: track.artist, track_name: track.title, album_name: track.album, duration: dur
        })).then(function (g) { return g && (g.syncedLyrics || g.plainLyrics || g.instrumental) ? g : null; });
      });
  }

  var coverCache = {};
  function fetchCover(track) {
    var key = norm(track.artist) + '|' + norm(track.album || track.title);
    if (coverCache[key]) return Promise.resolve(coverCache[key]);
    function itunes(term, entity) {
      return jsonp('https://itunes.apple.com/search?' + qs({ term: term, entity: entity, limit: 10, country: LOCALE.country || 'US' }))
        .then(function (d) {
          var hit = pickCover(d && d.results, track, entity);
          return hit ? { big: hit.artworkUrl100.replace('100x100bb', '600x600bb'), small: hit.artworkUrl100 } : null;
        });
    }
    function okArtist(name) { return scoreArtist(name, track.artist) > 0; }
    function deezer() {
      return jsonp('https://api.deezer.com/search?' + qs({
        q: 'artist:"' + track.artist + '" track:"' + cleanTitle(track.title) + '"', output: 'jsonp', limit: 5
      })).then(function (d) {
        var hit = (d && d.data || []).filter(function (r) { return r.album && r.album.cover_big && okArtist(r.artist && r.artist.name); })[0];
        return hit ? { big: hit.album.cover_big, small: hit.album.cover_small } : null;
      });
    }
    var tries = [];
    if (track.album) tries.push(function () { return itunes(track.artist + ' ' + track.album, 'album'); });
    tries.push(function () { return itunes(track.artist + ' ' + cleanTitle(track.title), 'song'); });
    tries.push(deezer);
    var p = Promise.resolve(null);
    tries.forEach(function (fn) {
      p = p.then(function (res) { return res || fn().catch(function () { return null; }); });
    });
    return p.then(function (res) { if (res) coverCache[key] = res; return res; });
  }

  /* ---------- services webOS ---------- */

  var bridges = []; // garder une référence, sinon le GC coupe l'abonnement
  function luna(method, params, cb) {
    return lunaCall(SVC + method, params, cb);
  }
  function lunaCall(uri, params, cb) {
    if (typeof root.PalmServiceBridge === 'undefined') return null;
    var b = new root.PalmServiceBridge();
    b.onservicecallback = function (msg) {
      var d; try { d = JSON.parse(msg); } catch (e) { return; }
      if (cb) cb(d);
    };
    b.call(uri, JSON.stringify(params || {}));
    if (params && params.subscribe) bridges.push(b);
    return b;
  }

  /* ---------- état ---------- */

  var state = {
    track: null, trackKey: '',
    lines: [], plain: false, msg: T.waiting,
    posMs: 0, posAt: 0, posDur: 0, playing: false,
    // Détection lecture/pause (voir isPlaying)
    lastPos: undefined, lastUpdAt: -1e9, lastAdvAt: -1e9, stopAt: -1e9, playAt: -1e9, periodic: 0,
    device: '', connected: true,
    screenOff: false, wakeUntil: 0, lastInput: 0, lastPlayingAt: 0, keepAwake: true, standbyTimers: [], focus: 1,
    offsetMs: 0, cur: -2, loadSeq: 0
  };
  try { state.offsetMs = parseInt(root.localStorage.getItem(OFFSET_KEY), 10) || 0; } catch (e) { /* ignore */ }
  try { state.keepAwake = root.localStorage.getItem(AWAKE_KEY) !== '0'; } catch (e) { /* ignore */ }

  function now() { return root.performance && performance.now ? performance.now() : Date.now(); }

  var STALE_MS = 1600;     // sans position qui avance depuis ce délai : on considère la lecture arrêtée
  var LATE_MS = 400;       // une position reçue juste après un "stop" est un message en retard

  // Lecture en cours ? La vérité principale est "la position avance".
  // Les téléphones qui envoient leur position en continu (~2 fois/s) passent en mode périodique ;
  // pour les autres on se fie aux événements lecture/arrêt.
  function isPlaying(t) {
    if (!state.connected) return false;
    var explicitPlay = state.playAt > state.stopAt;
    if (state.periodic >= 3) {
      var advancing = state.lastAdvAt > state.stopAt + LATE_MS && t - state.lastAdvAt < STALE_MS;
      var justResumed = explicitPlay && t - state.playAt < 1000;
      return advancing || justResumed;
    }
    return explicitPlay || state.lastAdvAt > state.stopAt + LATE_MS;
  }

  function currentPos() {
    var p = state.posMs;
    if (state.playing) p += Math.min(now() - state.posAt, STALE_MS);
    if (state.track && state.track.duration) p = Math.min(p, state.track.duration);
    return Math.max(0, p);
  }

  function updatePlaying() {
    var p = isPlaying(now());
    if (p === state.playing) return;
    if (!p) { state.posMs = currentPos(); } // figer là où on en est
    state.posAt = now();
    state.playing = p;
    renderPlaying();
  }

  /* ---------- interface ---------- */

  var el = {};
  function h(tag, cls, parent) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (parent) parent.appendChild(e);
    return e;
  }

  function buildUI() {
    var r = h('div', '', document.body);
    r.id = 'btl';
    el.root = r;
    el.bg = h('div', 'btl-bg', r);
    el.shade = h('div', 'btl-shade', r);
    var stage = h('div', 'btl-stage', r);
    el.stage = stage;
    var left = h('div', 'btl-left', stage);
    el.coverBox = h('div', 'btl-cover', left);
    el.cover = h('img', '', el.coverBox);
    el.cover.alt = '';
    el.cover.onload = function () { el.coverBox.className = 'btl-cover btl-has'; };
    el.title = h('span', 'btl-scroll', h('div', 'btl-title', left));
    el.artist = h('span', 'btl-scroll', h('div', 'btl-artist', left));
    el.album = h('span', 'btl-scroll', h('div', 'btl-album', left));
    var bar = h('div', 'btl-bar', left);
    el.barFill = h('div', 'btl-bar-fill', bar);
    var time = h('div', 'btl-time', left);
    el.elapsed = h('span', '', time);
    el.total = h('span', '', time);
    el.state = h('div', 'btl-state', left);
    el.device = h('div', 'btl-device', left);
    el.dock = h('div', 'btl-dock', left); // boutons + aide, remplacés par le spectre quand ils sont masqués
    el.viz = h('canvas', 'btl-viz', el.dock);
    el.ctrls = h('div', 'btl-ctrls', el.dock);
    el.btns = BUTTONS.map(function (b, i) {
      var d = h('div', 'btl-btn', el.ctrls);
      d.onmouseover = function () { state.focus = i; renderCtrls(); };
      d.onclick = function () { state.focus = i; activate(); };
      return d;
    });
    el.hint = h('div', 'btl-hint', el.dock);
    var right = h('div', 'btl-right', stage);
    el.lyrWrap = right;
    el.lyr = h('div', 'btl-lyrics', right);
    el.toast = h('div', 'btl-toast', r);
  }

  function setText(node, txt) { if (node.textContent !== txt) node.textContent = txt; }

  // Texte trop long : défilement aller-retour (pause à chaque bout), vitesse constante.
  var SCROLL_PX_S = 55, SCROLL_PAUSE_MS = 2500;
  function fitScroll(span) {
    if (span.__anim) { span.__anim.cancel(); span.__anim = null; }
    var over = span.scrollWidth - span.parentNode.clientWidth;
    if (over <= 2 || !span.animate) return;
    var move = over / SCROLL_PX_S * 1000, total = move + 2 * SCROLL_PAUSE_MS, p = SCROLL_PAUSE_MS / total;
    span.__anim = span.animate([
      { transform: 'translateX(0)', offset: 0 },
      { transform: 'translateX(0)', offset: p },
      { transform: 'translateX(' + (-over) + 'px)', offset: 1 - p },
      { transform: 'translateX(' + (-over) + 'px)', offset: 1 }
    ], { duration: total, iterations: Infinity, direction: 'alternate', easing: 'linear' });
  }
  function setScrollText(span, txt) {
    if (span.textContent === txt) return;
    span.textContent = txt;
    fitScroll(span);
    setTimeout(function () { if (span.textContent === txt) fitScroll(span); }, 800); // police chargée entre-temps
  }

  function renderTrack() {
    var t = state.track || {};
    setScrollText(el.title, t.title || '');
    setScrollText(el.artist, t.artist || '');
    setScrollText(el.album, t.album || '');
  }

  function renderLyrics() {
    el.lyr.innerHTML = '';
    el.lineEls = [];
    state.cur = -2;
    el.lyr.className = 'btl-lyrics' + (state.plain ? ' btl-plain' : '');
    if (!state.lines.length) {
      h('div', 'btl-line btl-msg', el.lyr).textContent = state.msg;
      el.lyr.style.transform = 'translateY(' + (el.lyrWrap.clientHeight / 2 - 40) + 'px)';
      return;
    }
    state.lines.forEach(function (l) {
      var d = h('div', 'btl-line', el.lyr);
      d.textContent = l.text || '♪';
      el.lineEls.push(d);
    });
    tick(true);
  }

  function centerOn(idx) {
    var wrapH = el.lyrWrap.clientHeight;
    var y;
    if (idx < 0) {
      y = wrapH * 0.45;
    } else {
      var d = el.lineEls[idx];
      y = wrapH * 0.45 - d.offsetTop - d.offsetHeight / 2;
    }
    el.lyr.style.transform = 'translateY(' + Math.round(y) + 'px)';
  }

  var lastBar = 0;
  function tick(force) {
    var pos = currentPos();
    var t = now();
    if (force || t - lastBar > 250) {
      lastBar = t;
      var dur = state.track && state.track.duration;
      el.barFill.style.transform = 'scaleX(' + (dur ? Math.max(0, Math.min(1, pos / dur)) : 0) + ')';
      setText(el.elapsed, state.track ? fmtTime(dur ? Math.min(pos, dur) : pos) : '');
      setText(el.total, dur ? fmtTime(dur) : '');
    }
    if (!state.lines.length || !el.lineEls) return;
    var idx;
    if (state.plain) {
      // Paroles non synchronisées : défilement proportionnel à l'avancement
      var d2 = state.track && state.track.duration;
      idx = d2 ? Math.floor((pos / d2) * state.lines.length) : 0;
      idx = Math.max(0, Math.min(state.lines.length - 1, idx));
    } else {
      idx = findLine(state.lines, pos + state.offsetMs);
    }
    if (idx === state.cur && !force) return;
    if (state.cur >= 0 && el.lineEls[state.cur]) el.lineEls[state.cur].className = 'btl-line btl-past';
    for (var i = Math.max(0, idx - 1); i <= Math.min(el.lineEls.length - 1, idx + 1); i++) {
      el.lineEls[i].className = 'btl-line' + (i < idx ? ' btl-past' : '');
    }
    if (force) {
      for (var j = 0; j < el.lineEls.length; j++) el.lineEls[j].className = 'btl-line' + (j < idx ? ' btl-past' : '');
    }
    if (idx >= 0 && !state.plain) el.lineEls[idx].className = 'btl-line btl-cur';
    state.cur = idx;
    centerOn(idx);
  }

  function loop() {
    try { updatePlaying(); tick(false); drawViz(); } catch (e) { /* ne jamais casser la boucle */ }
    root.requestAnimationFrame(loop);
  }

  var toastTimer = 0;
  function toast(msg) {
    el.toast.textContent = msg;
    el.toast.className = 'btl-toast btl-show';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.toast.className = 'btl-toast'; }, 1500);
  }

  function renderPlaying() {
    setText(el.state, !state.connected ? '' : (state.playing ? '' : (state.track ? T.pause : '')));
    if (state.playing) state.lastPlayingAt = now();
    renderRootClass();
    renderCtrls();
    if (state.playing) keepAwakeTick();
  }

  function renderDevice() {
    var txt = state.connected
      ? (state.device ? 'Bluetooth · ' + state.device : '')
      : T.disconnected + (state.device ? ' (' + state.device + ')' : '');
    setText(el.device, txt);
  }

  // Décalage lent de toute l'interface pour limiter le marquage de la dalle OLED
  function startDrift() {
    // ±2 % de l'écran (≈ ±38 x ±22 px en 1080p), transition douce de 4 s (voir CSS)
    setInterval(function () {
      var x = Math.round((Math.random() * 2 - 1) * root.innerWidth * 0.02);
      var y = Math.round((Math.random() * 2 - 1) * root.innerHeight * 0.02);
      el.stage.style.transform = 'translate(' + x + 'px,' + y + 'px)';
    }, 30000);
  }

  // Anti-marquage : les éléments fixes (boutons, aide, appareil) disparaissent après IDLE_MS sans appui,
  // et toute l'interface s'assombrit après DIM_MS de pause.
  var AB = { idleMs: 15000, dimMs: 120000 }; // modifiable pour les tests
  function isIdle() { return now() - state.lastInput > AB.idleMs; }
  function renderRootClass() {
    var t = now();
    var cls = [];
    if (!state.playing) cls.push('btl-paused');
    if (isIdle()) cls.push('btl-idle');
    if (vizShown()) cls.push('btl-viz-on');
    if (!state.playing && t - Math.max(state.lastInput, state.lastPlayingAt) > AB.dimMs) cls.push('btl-dim');
    var c = cls.join(' ');
    if (el.root.className !== c) el.root.className = c;
  }

  /* ---------- spectre audio ---------- */

  // Fourni par tv/spectrum.js (démon local sur la TV). Connexion ouverte seulement quand les barres
  // sont visibles : le démon ne capte le son que tant qu'un client est connecté.
  var SPECTRUM_URL = 'http://127.0.0.1:47321/bands';
  var VIZ_FALL = 0.9;      // descente des barres, en unités (0..255) par ms (~0,3 s du haut en bas)
  var viz = { es: null, target: null, cur: null, at: -1e9, lastDraw: 0, w: 0, h: 0 };
  function vizWanted() { return state.playing && state.connected && !state.screenOff && isIdle(); }
  function vizShown() { return vizWanted() && now() - viz.at < 1500; }
  function manageViz() {
    var want = vizWanted() && typeof root.EventSource === 'function';
    // Connexion fermée (démon absent ou redémarré) : nouvel essai toutes les 3 s
    if (viz.es && viz.es.readyState === 2 && now() - viz.esAt > 3000) { viz.es.close(); viz.es = null; }
    if (want && !viz.es) {
      try {
        viz.es = new root.EventSource(SPECTRUM_URL);
        viz.esAt = now();
        viz.es.onmessage = function (ev) {
          var hex = ev.data, n = hex.length >> 1;
          if (!viz.target || viz.target.length !== n) { viz.target = new Float32Array(n); viz.cur = new Float32Array(n); }
          for (var i = 0; i < n; i++) viz.target[i] = parseInt(hex.substr(i * 2, 2), 16);
          viz.at = now();
        };
      } catch (e) { viz.es = null; }
    } else if (!want && viz.es) {
      viz.es.close(); viz.es = null;
    }
  }
  function drawViz() {
    var t = now(), dt = Math.min(100, t - (viz.lastDraw || t));
    viz.lastDraw = t;
    if (!viz.cur || el.root.className.indexOf('btl-viz-on') < 0) return;
    var cv = el.viz, w = cv.clientWidth, hh = cv.clientHeight;
    if (!w || !hh) return;
    if (viz.w !== w || viz.h !== hh) { cv.width = viz.w = w; cv.height = viz.h = hh; }
    var stale = t - viz.at > 300; // plus de données : les barres retombent
    var ctx = cv.getContext('2d');
    ctx.clearRect(0, 0, w, hh);
    ctx.fillStyle = 'rgba(255,255,255,0.85)';
    var n = viz.cur.length, step = w / n, bw = Math.max(1, step * 0.62);
    for (var i = 0; i < n; i++) {
      var tg = stale ? 0 : viz.target[i];
      viz.cur[i] = tg >= viz.cur[i] ? tg : Math.max(tg, viz.cur[i] - VIZ_FALL * dt);
      var bh = Math.round(viz.cur[i] / 255 * hh);
      if (bh > 0) ctx.fillRect(Math.round(i * step), hh - bh, Math.round(bw), bh);
    }
  }

  /* ---------- boutons, écran, veille ---------- */

  var ICONS = {
    prev: '<path d="M6 5h2v14H6zM20 5v14L9 12z"/>',
    play: '<path d="M8 5v14l11-7z"/>',
    pause: '<path d="M7 5h4v14H7zM13 5h4v14h-4z"/>',
    next: '<path d="M16 5h2v14h-2zM4 5v14l11-7z"/>',
    screen: '<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
      '<rect x="3" y="4" width="18" height="12" rx="1.5"/><path d="M8 20h8M12 16v4M3 3l18 18"/></g>',
    awake: '<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="4"/>' +
      '<path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></g>',
    quit: '<path d="M6.4 5L5 6.4 10.6 12 5 17.6 6.4 19 12 13.4 17.6 19 19 17.6 13.4 12 19 6.4 17.6 5 12 10.6z"/>',
    sleep: '<path d="M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5z"/>'
  };
  var BUTTONS = ['prev', 'play', 'next', 'screen', 'awake', 'quit'];

  function svg(name) { return '<svg viewBox="0 0 24 24" fill="currentColor">' + ICONS[name] + '</svg>'; }

  function hintFor(id) {
    switch (id) {
      case 'prev': return T.prev;
      case 'play': return state.playing ? T.pause : T.play;
      case 'next': return T.next;
      case 'screen': return T.screen;
      case 'awake': return state.keepAwake ? T.awakeOn : T.awakeOff;
      case 'quit': return T.quit;
    }
    return '';
  }

  function renderCtrls() {
    if (!el.btns) return;
    BUTTONS.forEach(function (id, i) {
      var icon = id === 'play' ? (state.playing ? 'pause' : 'play') : (id === 'awake' ? (state.keepAwake ? 'awake' : 'sleep') : id);
      var cls = 'btl-btn' + (i === state.focus ? ' btl-focus' : '') + (id === 'awake' && state.keepAwake ? ' btl-on' : '');
      if (el.btns[i].getAttribute('data-icon') !== icon) {
        el.btns[i].innerHTML = svg(icon);
        el.btns[i].setAttribute('data-icon', icon);
      }
      if (el.btns[i].className !== cls) el.btns[i].className = cls;
    });
    setText(el.hint, hintFor(BUTTONS[state.focus]));
  }

  function activate() {
    switch (BUTTONS[state.focus]) {
      case 'prev': control('prev'); break;
      case 'play': control(state.playing ? 'pause' : 'play'); break;
      case 'next': control('next'); break;
      case 'screen': armScreenOff(); break;
      case 'quit': quit(); return;
      case 'awake':
        state.keepAwake = !state.keepAwake;
        try { root.localStorage.setItem(AWAKE_KEY, state.keepAwake ? '1' : '0'); } catch (e) { /* ignore */ }
        toast(state.keepAwake ? T.awakeOnToast : T.awakeOff);
        keepAwakeTick();
        break;
    }
    renderCtrls();
  }

  // Le système rallume l'écran à toute touche, y compris au relâchement du OK qui a demandé
  // l'extinction (observé : platformstarfish appelle turnOnScreen ~0,1 s après). On éteint donc
  // seulement après le relâchement (+ marge), ou après un délai si le relâchement n'arrive pas.
  var OFF_AFTER_KEYUP_MS = 400, OFF_FALLBACK_MS = 1500;
  var offTimer = null;
  function armScreenOff() {
    state.screenOffArmed = true;
    clearTimeout(offTimer);
    offTimer = setTimeout(fireScreenOff, OFF_FALLBACK_MS);
  }
  function cancelScreenOff() { state.screenOffArmed = false; clearTimeout(offTimer); }
  function fireScreenOff() { if (!state.screenOffArmed) return; cancelScreenOff(); screenOff(); }
  function onKeyUp() {
    if (!state.screenOffArmed) return;
    clearTimeout(offTimer);
    offTimer = setTimeout(fireScreenOff, OFF_AFTER_KEYUP_MS);
  }

  function screenOff() {
    lunaCall(TVPOWER + 'turnOffScreen', {}, function (d) { if (d.returnValue) { state.screenOff = true; state.wakeUntil = 0; } });
  }
  // Le rallumage prend 1 à 3 s : pendant ce temps (et 0,7 s après), les touches sont ignorées,
  // sinon les appuis répétés de l'utilisateur changent de morceau ou mettent en pause.
  var WAKE_MAX_MS = 4000, WAKE_GRACE_MS = 700;
  function screenOn() {
    state.screenOff = false;
    state.wakeUntil = now() + WAKE_MAX_MS;
    lunaCall(TVPOWER + 'turnOnScreen', {});
  }
  function waking() { return now() < state.wakeUntil; }

  // Empêcher la veille seulement pendant la lecture : en pause, la TV garde
  // son comportement normal (économiseur d'écran, arrêt auto), ce qui protège la dalle OLED.
  function wantAwake() { return state.keepAwake && state.playing && state.connected; }

  // L'économiseur d'écran demande la permission à chaque client inscrit : on refuse pendant la lecture.
  function onScreenSaverRequest(d) {
    if (d.timestamp === undefined) return;
    lunaCall(TVPOWER + 'responseScreenSaverRequest', { clientName: CLIENT, ack: !wantAwake(), timestamp: d.timestamp });
  }

  // Arrêt automatique (~4 h sans activité) : on remet ses minuteries à zéro, comme un appui télécommande.
  function keepAwakeTick() {
    if (!wantAwake()) return;
    state.standbyTimers.forEach(function (id) {
      lunaCall(NOP + 'removeNopTimer', { timerId: id, option: 'reset' });
    });
  }

  function onTimers(d) {
    if (!d || !d.timers) return;
    state.standbyTimers = d.timers.map(function (t) { return t.type; })
      .filter(function (id) { return /automaticStandby/i.test(id); });
  }

  function onPowerState(d) {
    if (!d || !d.state) return;
    var off = d.state === 'Screen Off';
    if (off && waking()) return; // ancien état reçu pendant le rallumage
    state.screenOff = off;
    if (!off && waking()) state.wakeUntil = Math.min(state.wakeUntil, now() + WAKE_GRACE_MS); // écran visible
  }

  /* ---------- logique ---------- */

  function onTrack(info) {
    if (!info || !info.title) return;
    var key = [info.title, info.artist, info.album].join('|');
    if (key === state.trackKey) {
      if (info.duration && state.track) state.track.duration = info.duration;
      return;
    }
    state.trackKey = key;
    state.track = { title: info.title, artist: info.artist || '', album: info.album || '', duration: info.duration || 0 };
    // La position du nouveau morceau arrive souvent AVANT ses infos : ne pas l'écraser
    var fresh = now() - state.lastUpdAt < 1500 && info.duration && state.posDur === info.duration;
    if (!fresh) { state.posMs = 0; state.posAt = now(); state.lastPos = undefined; }
    state.lines = []; state.plain = false; state.msg = T.searching;
    renderTrack();
    renderLyrics();
    el.coverBox.className = 'btl-cover';
    var seq = ++state.loadSeq;
    var track = state.track;

    fetchCover(track).then(function (c) {
      if (seq !== state.loadSeq) return;
      if (c) {
        el.cover.src = c.big;
        el.bg.style.backgroundImage = 'url("' + c.small + '")';
      } else {
        el.cover.removeAttribute('src');
        el.bg.style.backgroundImage = '';
      }
    });

    fetchLyrics(track).then(function (r) {
      if (seq !== state.loadSeq) return;
      if (r && r.instrumental) { state.msg = T.instrumental; }
      else if (r && r.syncedLyrics) { state.lines = parseLRC(r.syncedLyrics); }
      else if (r && r.plainLyrics) {
        state.plain = true;
        state.lines = r.plainLyrics.split(/\r?\n/).map(function (s) { return { t: 0, text: s.trim() }; });
      } else { state.msg = T.notFound; }
      renderLyrics();
    }).catch(function () {
      if (seq !== state.loadSeq) return;
      state.msg = T.offline;
      renderLyrics();
    });
  }

  function onPosition(d) {
    if (typeof d.position !== 'number') return;
    var t = now();
    var sameTrack = !d.duration || !state.posDur || d.duration === state.posDur;
    if (sameTrack && state.lastPos !== undefined && d.position > state.lastPos) {
      // Mises à jour régulières (< 1,2 s d'écart) : ce téléphone envoie sa position en continu
      if (t - state.lastUpdAt < 1200) state.periodic = Math.min(state.periodic + 1, 10);
      if (t - state.stopAt > LATE_MS) state.lastAdvAt = t;
    }
    state.lastUpdAt = t;
    state.lastPos = d.position;
    if (d.duration) state.posDur = d.duration;
    state.posMs = d.position;
    state.posAt = t;
    if (d.duration && state.track && (!state.track.duration || sameTrack)) state.track.duration = d.duration;
    updatePlaying();
  }

  function onState(d) {
    if (!d || !d.status) return;
    if (d.peerDeviceName && d.peerDeviceName !== state.device) { state.device = d.peerDeviceName; renderDevice(); }
    var t = now();
    if (d.status === 'playing') { state.playAt = t; state.connected = true; }
    else if (d.status === 'stopped' || d.status === 'connected') { state.stopAt = t; state.connected = true; }
    else if (d.status === 'disconnected') {
      state.stopAt = t; state.connected = false;
      if (state.screenOff) screenOn(); // comme Sound Share : rallumer à la déconnexion
    }
    renderDevice();
    updatePlaying();
    renderPlaying();
  }

  function control(cmd) { luna('controlPlayer', { cmd: cmd }); }

  // Retour : quitter l'appli (Sound Share n'a pas de bouton de sortie accessible sous l'overlay)
  // platformBack (ce qu'utilise Sound Share) ; si l'appli est encore visible peu après,
  // fermeture par le gestionnaire d'applis, puis window.close en dernier recours.
  function quit() {
    state.quitCalls = (state.quitCalls || 0) + 1;
    var id = (root.PalmSystem && root.PalmSystem.identifier) || 'com.webos.app.btspeakerapp';
    id = String(id).split(' ')[0];
    try { if (root.PalmSystem && root.PalmSystem.platformBack) root.PalmSystem.platformBack(); } catch (err) { /* ignore */ }
    setTimeout(function () {
      if (document.hidden) return;
      lunaCall('luna://com.webos.applicationManager/closeByAppId', { id: id });
      setTimeout(function () {
        if (document.hidden) return;
        try { root.close(); } catch (err) { /* ignore */ }
      }, 600);
    }, 400);
  }

  function onKey(e) {
    var k = e.keyCode;
    if (state.screenOffArmed && !e.repeat) cancelScreenOff(); // autre appui : extinction annulée
    var handled = true;
    // Écran éteint : n'importe quelle touche le rallume (et ne fait rien d'autre)
    if (state.screenOff || waking()) {
      if (state.screenOff) screenOn();
      e.preventDefault(); e.stopPropagation();
      return;
    }
    // Interface masquée : flèches et OK la font seulement réapparaître
    var wasIdle = /btl-idle|btl-dim/.test(el.root.className); // ce que l'utilisateur voit
    state.lastInput = now();
    renderRootClass();
    if (wasIdle && (k === 13 || (k >= 37 && k <= 40))) { e.preventDefault(); e.stopPropagation(); return; }
    switch (k) {
      case 461: case 27: case 8: quit(); break;                         // Retour : quitter
      case 13: activate(); break;                                      // OK : bouton sélectionné
      case 37: state.focus = Math.max(0, state.focus - 1); renderCtrls(); break;                   // Gauche
      case 39: state.focus = Math.min(BUTTONS.length - 1, state.focus + 1); renderCtrls(); break;  // Droite
      case 415: control('play'); break;                                // Lecture
      case 19: control('pause'); break;                                // Pause
      case 412: control('prev'); break;                                // Retour rapide
      case 417: control('next'); break;                                // Avance rapide
      case 38: case 40:                                                // Haut / Bas : décalage
        state.offsetMs += (k === 38 ? OFFSET_STEP : -OFFSET_STEP);
        try { root.localStorage.setItem(OFFSET_KEY, String(state.offsetMs)); } catch (err) { /* ignore */ }
        toast(T.offset + (LOCALE.lang === 'fr' ? ' : ' : ': ') + (state.offsetMs > 0 ? '+' : '') + (state.offsetMs / 1000).toFixed(1) + ' s');
        tick(true);
        break;
      default: handled = false; // le reste passe à Sound Share
    }
    if (handled) { e.preventDefault(); e.stopPropagation(); }
  }

  function start() {
    buildUI();
    renderTrack();
    renderLyrics();
    renderPlaying();
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('keyup', onKeyUp, true);
    luna('getMediaInfo', { subscribe: true }, onTrack);
    luna('getPlayStatus', { subscribe: true }, onPosition);
    luna('getState', { subscribe: true }, onState);
    lunaCall(TVPOWER + 'getPowerState', { subscribe: true }, onPowerState);
    lunaCall(TVPOWER + 'registerScreenSaverRequest', { subscribe: true, clientName: CLIENT }, onScreenSaverRequest);
    lunaCall(NOP + 'getTimerInfo', { subscribe: true }, onTimers);
    setInterval(keepAwakeTick, 5 * 60000);
    renderCtrls();
    startDrift();
    state.lastInput = state.lastPlayingAt = now();
    setInterval(function () { if (state.playing) state.lastPlayingAt = now(); manageViz(); renderRootClass(); }, 500);
    root.requestAnimationFrame(loop);
    root.__btlyrics = { viz: viz, antiburn: AB, state: state, onTrack: onTrack, onPosition: onPosition, onState: onState };
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})(typeof window !== 'undefined' ? window : this);
