// Rejoue une séquence d'événements btaudiosnk (tirée d'une capture réelle sur la TV)
// et vérifie l'état lecture/pause affiché. Usage : node dev/scenario.js (NODE_PATH vers playwright)
const { firefox } = require('playwright');
const path = require('path');
const assert = require('assert');

const T1 = { title: 'One Day', artist: 'Imagine Dragons', album: 'Mercury - Acts 1 & 2', duration: 151337 };
const T2 = { title: "It's Ok", artist: 'Imagine Dragons', album: 'Mercury - Acts 1 & 2', duration: 202498 };

(async () => {
  const b = await firefox.launch();
  const p = await b.newPage({ viewport: { width: 1920, height: 1080 } });
  const errors = [];
  p.on('pageerror', e => errors.push(e.message));
  await p.goto('file://' + path.resolve(__dirname, 'preview.html') + '?auto=0&lang=fr');
  await p.waitForTimeout(300);
  const emit = (m, d) => p.evaluate(([m, d]) => window.__emit(m, d), [m, d]);
  const st = () => p.evaluate(() => {
    const s = window.__btlyrics.state;
    return { playing: s.playing, label: document.querySelector('#btl .btl-state').textContent,
      device: document.querySelector('#btl .btl-device').textContent, pos: Math.round(s.posMs), title: s.track && s.track.title };
  });
  const wait = ms => p.waitForTimeout(ms);
  let pos = 0;
  async function play(ms, dur) { // positions toutes les ~540 ms comme un téléphone Android
    for (let t = 0; t < ms; t += 540) { pos += 540; await emit('getPlayStatus', { position: pos, duration: dur }); await wait(540); }
  }

  // Connexion : état "connected" puis infos et lecture
  await emit('getState', { status: 'connected', peerDeviceName: 'My Phone' });
  await emit('getMediaInfo', T1);
  await emit('getState', { status: 'playing', peerDeviceName: 'My Phone' });
  await play(3000, T1.duration);
  let s = await st();
  assert.strictEqual(s.playing, true, 'lecture attendue'); assert.strictEqual(s.label, '');
  assert.strictEqual(s.device, 'Bluetooth · My Phone');
  console.log('1. lecture OK', s);

  // Pause : stop, puis une position EN RETARD qui avance (le bug d'origine)
  await emit('getState', { status: 'stopped', peerDeviceName: 'My Phone' });
  await wait(50);
  await emit('getPlayStatus', { position: pos + 300, duration: T1.duration });
  await wait(2000);
  s = await st();
  assert.strictEqual(s.playing, false, 'pause attendue malgré la position en retard'); assert.strictEqual(s.label, 'Pause');
  console.log('2. pause + message en retard OK', s);

  // Suivant pendant la pause : le téléphone repart sur un nouveau morceau.
  // Ordre réel observé : position du nouveau morceau AVANT ses infos, puis "playing".
  pos = 0;
  await emit('getPlayStatus', { position: 10, duration: T2.duration });
  await wait(250);
  await emit('getMediaInfo', T2);
  await play(1700, T2.duration);
  s = await st();
  assert.strictEqual(s.title, "It's Ok");
  assert.strictEqual(s.playing, true, 'lecture attendue après "suivant" même sans événement playing');
  assert.ok(s.pos > 1000, 'position du nouveau morceau conservée');
  console.log('3. suivant sans événement playing OK', s);

  // Le téléphone arrête d'envoyer la position sans prévenir (événement perdu)
  await wait(2500);
  s = await st();
  assert.strictEqual(s.playing, false, 'arrêt attendu quand la position ne bouge plus');
  console.log('4. position figée => arrêt OK', s);

  // Reprise : "playing" puis positions
  await emit('getState', { status: 'playing', peerDeviceName: 'My Phone' });
  await wait(100);
  s = await st();
  assert.strictEqual(s.playing, true, 'reprise immédiate sur événement playing');
  await play(1600, T2.duration);
  s = await st();
  assert.strictEqual(s.playing, true);
  console.log('5. reprise OK', s);

  // Enchaînement rapide pause/lecture/pause
  await emit('getState', { status: 'stopped' }); await wait(150);
  await emit('getState', { status: 'playing' }); await wait(150);
  await emit('getState', { status: 'stopped' }); await wait(60);
  await emit('getPlayStatus', { position: pos + 200, duration: T2.duration }); // en retard
  await wait(1800);
  s = await st();
  assert.strictEqual(s.playing, false, 'pause finale attendue');
  console.log('6. enchaînement rapide OK', s);

  // Boutons : reprise via OK (focus par défaut sur lecture/pause)
  const calls = () => p.evaluate(() => window.__mock.calls.map(c => c[0] + ' ' + c[1]));
  const key = k => p.evaluate(k => document.dispatchEvent(new KeyboardEvent('keydown', { keyCode: k, bubbles: true })), k);
  const keyCode = k => p.evaluate(k => {
    const e = new KeyboardEvent('keydown', { bubbles: true }); Object.defineProperty(e, 'keyCode', { get: () => k });
    document.dispatchEvent(e);
  }, k);
  await keyCode(13);
  let c = await calls();
  assert.ok(c[c.length - 1].indexOf('controlPlayer {"cmd":"play"}') === 0, 'OK sur lecture : ' + c[c.length - 1]);
  await emit('getState', { status: 'playing' });
  await play(1100, T2.duration);

  // Anti-veille actif pendant la lecture : refus de l'économiseur + reset des minuteries
  await emit('getTimerInfo', { timers: [{ type: '[TIMER]automaticStandbyDefault:13500' }, { type: '[TIMER]ScreenSaver:130' }] });
  await emit('registerScreenSaverRequest', { timestamp: 123 });
  await wait(50);
  c = await calls();
  assert.ok(c.some(x => x === 'responseScreenSaverRequest {"clientName":"btlyrics","ack":false,"timestamp":123}'), 'refus économiseur attendu');
  console.log('8. anti-veille pendant la lecture OK');

  // Droite x2 -> bouton écran, OK -> turnOffScreen ; une touche -> turnOnScreen sans autre action
  await keyCode(39); await keyCode(39); await keyCode(13);
  await wait(200);
  c = await calls();
  assert.ok(c[c.length - 1].indexOf('turnOffScreen') < 0, 'pas d\'extinction avant le relâchement de OK');
  await p.evaluate(() => document.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true })));
  await wait(250);
  c = await calls();
  assert.ok(c[c.length - 1].indexOf('turnOffScreen') < 0, 'marge après relâchement');
  await wait(300);
  c = await calls();
  assert.ok(c[c.length - 1].indexOf('turnOffScreen') === 0, 'extinction écran attendue');
  const hint = await p.evaluate(() => document.querySelector('#btl .btl-hint').textContent);
  await keyCode(39);
  await wait(30);
  c = await calls();
  assert.ok(c[c.length - 1].indexOf('turnOnScreen') === 0, 'rallumage attendu');
  // Appuis répétés pendant le rallumage : ignorés (ni pause ni changement de morceau)
  const n0 = (await calls()).length;
  await keyCode(13); await keyCode(417); await keyCode(39);
  assert.strictEqual((await calls()).length, n0, 'touches ignorées pendant le rallumage');
  await emit('getPowerState', { state: 'Screen Off' }); // ancien état en retard
  await keyCode(13);
  assert.strictEqual((await calls()).length, n0, 'pas de second rallumage ni de commande');
  await emit('getPowerState', { state: 'Active' });
  await keyCode(13);
  assert.strictEqual((await calls()).length, n0, 'encore ignoré juste après le rallumage');
  await wait(800);
  console.log('9b. appuis pendant le rallumage ignorés OK');
  const focus = await p.evaluate(() => window.__btlyrics.state.focus);
  assert.strictEqual(focus, 3, 'la touche de rallumage ne doit pas déplacer le focus');
  console.log('9. écran éteint / rallumé OK —', hint);

  // Bouton anti-veille : désactivation -> l'économiseur est accepté
  await keyCode(39); await keyCode(13);
  await emit('registerScreenSaverRequest', { timestamp: 456 });
  await wait(50);
  c = await calls();
  assert.ok(c.some(x => x === 'responseScreenSaverRequest {"clientName":"btlyrics","ack":true,"timestamp":456}'), 'acceptation attendue');
  await keyCode(13); // réactiver pour la suite
  console.log('10. bouton anti-veille OK');
  await p.screenshot({ path: (process.argv[2] || 'scenario.png').replace('.png', '-ctrls.png') });

  // En pause, l'économiseur est autorisé même avec l'anti-veille activé
  await emit('getState', { status: 'stopped' });
  await wait(100);
  await emit('registerScreenSaverRequest', { timestamp: 789 });
  await wait(50);
  c = await calls();
  assert.ok(c.some(x => x === 'responseScreenSaverRequest {"clientName":"btlyrics","ack":true,"timestamp":789}'), 'économiseur autorisé en pause');
  console.log('11. économiseur autorisé en pause OK');

  // Temps affiché sous la barre
  const time = await p.evaluate(() => document.querySelector('#btl .btl-time').textContent);
  assert.ok(/^0:0\d3:22$/.test(time), 'temps écoulé / durée : ' + time);
  console.log('12a. temps OK', time);

  // Bouton Quitter (dernier) puis touche Retour
  await keyCode(39); await keyCode(39); await keyCode(13);
  assert.strictEqual(await p.evaluate(() => window.__btlyrics.state.quitCalls), 1, 'bouton Quitter');
  await wait(1200);
  c = await calls();
  assert.ok(c.indexOf('platformBack ') >= 0 && c.some(x => x.indexOf('closeByAppId {"id":"com.webos.app.btspeakerapp"}') === 0) && c.indexOf('close ') >= 0,
    'cascade de sortie : ' + c.slice(-4).join(' | '));
  // Retour : quitter l'appli
  await keyCode(461);
  assert.strictEqual(await p.evaluate(() => window.__btlyrics.state.quitCalls), 2, 'Retour doit quitter');
  console.log('12. Retour => quitter OK');

  // Anti-marquage (délais raccourcis) : masquage des boutons, réveil sans action, assombrissement en pause
  await p.evaluate(() => { window.__btlyrics.antiburn.idleMs = 500; window.__btlyrics.antiburn.dimMs = 3000; });
  await wait(1700);
  let cls = await p.evaluate(() => document.getElementById('btl').className);
  assert.ok(/btl-idle/.test(cls) && !/btl-dim/.test(cls), 'boutons masqués : ' + cls);
  const n1 = (await calls()).length, f1 = await p.evaluate(() => window.__btlyrics.state.focus);
  await keyCode(39); await keyCode(13);
  assert.strictEqual(await p.evaluate(() => window.__btlyrics.state.focus), f1, 'flèche de réveil sans effet');
  assert.ok(!/btl-idle/.test(await p.evaluate(() => document.getElementById('btl').className)), 'boutons revenus');
  await wait(3600);
  cls = await p.evaluate(() => document.getElementById('btl').className);
  assert.ok(/btl-dim/.test(cls), 'assombri après une longue pause : ' + cls);
  await emit('getState', { status: 'playing' }); await wait(1100);
  cls = await p.evaluate(() => document.getElementById('btl').className);
  assert.ok(!/btl-dim/.test(cls), 'plus assombri en lecture : ' + cls);
  await emit('getState', { status: 'stopped' });
  await p.evaluate(() => { window.__btlyrics.antiburn.idleMs = 15000; window.__btlyrics.antiburn.dimMs = 120000; });
  console.log('13. anti-marquage OK');

  // Spectre : faux démon SSE local, barres visibles quand les boutons sont masqués pendant la lecture
  const http = require('http');
  let sseClients = 0;
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Access-Control-Allow-Origin': '*' });
    sseClients++;
    const iv = setInterval(() => {
      const b = Buffer.alloc(32); for (let i = 0; i < 32; i++) b[i] = Math.max(0, 230 - i * 5 - Math.random() * 60);
      res.write('data: ' + b.toString('hex') + '\n\n');
    }, 33);
    req.on('close', () => { clearInterval(iv); sseClients--; });
  }).listen(47321, '127.0.0.1');
  await p.evaluate(() => { window.__btlyrics.antiburn.idleMs = 500; });
  await emit('getState', { status: 'playing' });
  await play(4400, T2.duration);
  cls = await p.evaluate(() => document.getElementById('btl').className);
  assert.ok(/btl-viz-on/.test(cls), 'spectre affiché : ' + cls);
  assert.strictEqual(sseClients, 1, 'une connexion au démon');
  const lit = await p.evaluate(() => {
    const cv = document.querySelector('#btl .btl-viz'); const d = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data;
    let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i]) n++; return n;
  });
  assert.ok(lit > 1000, 'barres dessinées : ' + lit);
  await p.screenshot({ path: (process.argv[2] || 'scenario.png').replace('.png', '-viz.png') });
  await p.evaluate(() => { window.__btlyrics.antiburn.idleMs = 15000; });
  await keyCode(37); // un appui : boutons de retour, connexion fermée
  await wait(800);
  cls = await p.evaluate(() => document.getElementById('btl').className);
  assert.ok(!/btl-viz-on/.test(cls), 'spectre masqué après un appui');
  assert.strictEqual(sseClients, 0, 'connexion fermée quand le spectre est masqué');
  await p.evaluate(() => { window.__btlyrics.antiburn.idleMs = 15000; });
  srv.close();
  console.log('14. spectre OK (' + lit + ' pixels)');

  // Déconnexion
  await emit('getState', { status: 'disconnected', peerDeviceName: 'My Phone' });
  await wait(100);
  s = await st();
  assert.strictEqual(s.device, 'Bluetooth déconnecté (My Phone)');
  console.log('7. déconnexion OK', s);

  assert.deepStrictEqual(errors, []);
  await p.screenshot({ path: process.argv[2] || 'scenario.png' });
  await b.close();
  console.log('Scénario OK');
})().catch(e => { console.error('ECHEC', e.message); process.exit(1); });
