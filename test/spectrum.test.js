// Tests du calcul de spectre (tv/spectrum.js)
const assert = require('assert');
const s = require('../tv/spectrum.js');
function sine(f, a) { const x = new Float64Array(s.N); for (let i = 0; i < s.N; i++) x[i] = a * Math.sin(2 * Math.PI * f * i / s.RATE); return x; }
function bandOf(f) { const k = f * s.N / s.RATE; for (let b = 0; b < s.NB; b++) if (k >= s.edges[b] && k < s.edges[b + 1]) return b; return -1; }

const silence = s.computeBands(new Float64Array(s.N));
assert.ok(silence.every(v => v === 0), 'silence -> barres vides');

[100, 1000, 8000].forEach(f => {
  const out = Array.from(s.computeBands(sine(f, 0.5)));
  const max = out.indexOf(Math.max.apply(null, out));
  assert.ok(Math.abs(max - bandOf(f)) <= 1, f + ' Hz : barre ' + max + ' attendue ' + bandOf(f) + ' ' + out.join(','));
  assert.ok(out[max] > 180, f + ' Hz assez haute : ' + out[max]);
  const far = out.filter((v, i) => Math.abs(i - max) > 3);
  assert.ok(Math.max.apply(null, far) < out[max] - 80, f + ' Hz : les autres barres restent basses');
});
// Gain automatique : un morceau faible remplit les barres après adaptation, le silence reste vide
const agc = s.makeAgc();
let lv; for (let i = 0; i < 400; i++) lv = Math.max.apply(null, agc(s.bandsDb(sine(1000, 0.01))));
assert.ok(lv > 230, 'morceau faible après adaptation : ' + lv);
const loud = Math.max.apply(null, agc(s.bandsDb(sine(1000, 0.5))));
assert.strictEqual(loud, 255);
assert.ok(Math.max.apply(null, agc(s.bandsDb(sine(1000, 0.00002)))) === 0, 'quasi-silence -> vide');
console.log('Spectre OK, bandes (bins FFT) :', s.edges.join(' '));
