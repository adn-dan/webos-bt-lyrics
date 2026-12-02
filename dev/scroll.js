// Vérifie le défilement des textes trop longs (titre, artiste, album). Usage : node dev/scroll.js [capture.png]
const { firefox } = require('playwright');
const path = require('path');
const assert = require('assert');
(async () => {
  const b = await firefox.launch();
  const p = await b.newPage({ viewport: { width: 1920, height: 1080 } });
  const q = new URLSearchParams({ title: "I'll Write a Song for You (Remastered Extended Version 2024)", artist: 'Earth, Wind & Fire', album: "All 'N All (Expanded Edition with Bonus Tracks and Rarities)", duration: 324000, lang: 'fr' });
  await p.goto('file://' + path.resolve(__dirname, 'preview.html') + '?' + q);
  await p.waitForTimeout(4500);
  const r = await p.evaluate(() => ['title', 'artist', 'album'].map(c => {
    const s = document.querySelector('#btl .btl-' + c + ' .btl-scroll');
    return { c, anim: s.getAnimations().length, x: getComputedStyle(s).transform };
  }));
  console.log(r);
  assert.strictEqual(r[0].anim, 1, 'titre long : défilement');
  assert.strictEqual(r[1].anim, 0, 'artiste court : fixe');
  assert.strictEqual(r[2].anim, 1, 'album long : défilement');
  assert.notStrictEqual(r[0].x, 'none', 'le titre a commencé à défiler');
  await p.screenshot({ path: process.argv[2] || 'scroll.png' });
  await b.close();
  console.log('Défilement OK');
})().catch(e => { console.error('ECHEC', e.message); process.exit(1); });
