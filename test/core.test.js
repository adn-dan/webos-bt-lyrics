// Tests des fonctions pures de tv/lyrics.js + appel réel à LRCLIB. Lancer : node test/core.test.js
const assert = require('assert');
const core = require('../tv/lyrics.js');

const lrc = '[ti:x]\n[00:01.50]Un\n[00:03.2]Deux\n[01:02.345][01:10.00]Refrain\n[00:00.00]\nTexte sans temps';
const lines = core.parseLRC(lrc);
assert.deepStrictEqual(lines.map(l => l.t), [0, 1500, 3200, 62345, 70000]);
assert.deepStrictEqual(lines.map(l => l.text), ['', 'Un', 'Deux', 'Refrain', 'Refrain']);

assert.strictEqual(core.findLine(lines, -10), -1);
assert.strictEqual(core.findLine(lines, 0), 0);
assert.strictEqual(core.findLine(lines, 1499), 0);
assert.strictEqual(core.findLine(lines, 1500), 1);
assert.strictEqual(core.findLine(lines, 65000), 3);
assert.strictEqual(core.findLine(lines, 999999), 4);
assert.strictEqual(core.findLine([], 10), -1);

assert.strictEqual(core.cleanTitle('Song (feat. Someone)'), 'Song');
assert.strictEqual(core.cleanTitle('Song - Remastered 2011'), 'Song');
assert.strictEqual(core.cleanTitle("It's Ok"), "It's Ok");
assert.strictEqual(core.norm('Beyoncé & JAY-Z'), 'beyonce jay z');

const pick = core.pickLyrics([
  { duration: 200, plainLyrics: 'a' },
  { duration: 150, syncedLyrics: '[00:01.00]x' },
  { duration: 300, syncedLyrics: '[00:01.00]y' },
], 151);
assert.strictEqual(pick.syncedLyrics, '[00:01.00]x');
assert.strictEqual(core.pickLyrics([{ duration: 300, syncedLyrics: 'z' }], 151), null);
// Vote : la fiche de l'album exact porte les paroles d'une autre chanson, la majorité gagne
const bad = { duration: 324, albumName: "All 'N All", syncedLyrics: '[00:01.00]Now, I\'m craving your body' };
const good = alb => ({ duration: 324, albumName: alb, syncedLyrics: '[00:02.00]I thirst but never quench' });
assert.strictEqual(core.pickLyrics([bad, good('The Essential'), good('Collections')], 324, "All 'N All").albumName, 'The Essential');
// Égalité : l'album exact départage
assert.strictEqual(core.pickLyrics([good('Gold'), bad], 324, "All 'N All").albumName, "All 'N All");

(async () => {
  // Cas réel signalé : Earth, Wind & Fire, I'll Write a Song for You (album All 'N All)
  const ewf = await (await fetch('https://lrclib.net/api/search?' + new URLSearchParams({ track_name: "I'll Write a Song for You", artist_name: 'Earth, Wind & Fire' }))).json();
  const pe = core.pickLyrics(ewf, 324, "All 'N All");
  assert.ok(/I thirst but never quench/.test(pe.plainLyrics), 'EWF : bonnes paroles attendues, obtenu ' + pe.albumName);
  console.log('LRCLIB EWF OK :', pe.albumName);
  const u = 'https://lrclib.net/api/get?artist_name=Imagine%20Dragons&track_name=One%20Day&album_name=Mercury%20-%20Acts%201%20%26%202&duration=151';
  const r = await (await fetch(u)).json();
  const real = core.parseLRC(r.syncedLyrics);
  assert.ok(real.length > 10, 'paroles synchronisées attendues');
  console.log('LRCLIB OK :', real.length, 'lignes, 1re =', JSON.stringify(real[0]));
  console.log('Tous les tests passent');
})().catch(e => { console.error(e); process.exit(1); });

// Langue et temps
{
  const assert = require('assert');
  const c = require('../tv/lyrics.js');
  assert.deepStrictEqual(c.pickLocale([undefined, 'fr-FR']), { lang: 'fr', country: 'FR' });
  assert.deepStrictEqual(c.pickLocale(['de_DE']), { lang: 'de', country: 'DE' });
  assert.deepStrictEqual(c.pickLocale(['zh-Hans-CN']), { lang: 'en', country: 'CN' });
  assert.deepStrictEqual(c.pickLocale(['es']), { lang: 'es', country: '' });
  assert.deepStrictEqual(c.pickLocale(['', 'n/a']), { lang: 'en', country: '' });
  const keys = Object.keys(c.I18N.en).sort().join();
  Object.keys(c.I18N).forEach(l => assert.strictEqual(Object.keys(c.I18N[l]).sort().join(), keys, 'clés ' + l));
  assert.strictEqual(c.fmtTime(83000), '1:23');
  assert.strictEqual(c.fmtTime(3723000), '1:02:03');
  assert.strictEqual(c.fmtTime(0), '0:00');
  console.log('Langue et temps OK');
}
