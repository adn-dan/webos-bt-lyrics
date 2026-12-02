#!/usr/bin/env node
// BT Lyrics : spectre audio en direct pour l'overlay (à lancer SUR LA TV, root, Node 8).
// Capture la sortie son de la TV (ALSA hw:0,12 "MARS DSNOOP", lecture seule) uniquement
// tant qu'un client est connecté, calcule NB bandes de fréquence (FFT) et les envoie
// en Server-Sent Events sur http://127.0.0.1:PORT/bands. N'écrit aucun fichier.
'use strict';

const PORT = +(process.env.BTL_SPECTRUM_PORT || 47321);
const DEVICE = process.env.BTL_SPECTRUM_DEVICE || 'hw:0,12';
const RATE = 48000;
const N = 2048;           // taille de FFT (fenêtre ~43 ms)
const HOP = 800;          // une trame toutes les ~17 ms (60 par seconde)
const NB = 32;            // nombre de barres
const F_MIN = 40, F_MAX = 16000;
const RANGE_DB = 48;      // dynamique affichée sous la crête récente
const SILENCE_DB = -75;   // en dessous : silence, barres vides (pas d'amplification du bruit)
const MIN_PEAK_DB = -45;  // crête de référence minimale (un morceau très faible n'est pas gonflé à l'infini)
const AGC_FALL_DB = 0.075; // descente de la crête de référence par trame (~4,5 dB/s)

/* ---------- calcul (fonctions pures, testées en local) ---------- */

const hann = new Float64Array(N);
for (let i = 0; i < N; i++) hann[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1));

// FFT radix-2 en place
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2;
        const xr = re[b] * cr - im[b] * ci, xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
}

// Limites des bandes, réparties en échelle logarithmique (au moins un bin FFT par bande)
const edges = [];
for (let b = 0; b <= NB; b++) {
  const f = F_MIN * Math.pow(F_MAX / F_MIN, b / NB);
  edges.push(Math.max(1, Math.round(f * N / RATE)));
}
for (let b = 1; b <= NB; b++) if (edges[b] <= edges[b - 1]) edges[b] = edges[b - 1] + 1;

const re = new Float64Array(N), im = new Float64Array(N);
// samples : Float64Array de N échantillons mono dans [-1, 1] -> Float64Array de NB niveaux en dB
function bandsDb(samples) {
  for (let i = 0; i < N; i++) { re[i] = samples[i] * hann[i]; im[i] = 0; }
  fft(re, im);
  const out = new Float64Array(NB);
  const ref = N / 4; // amplitude d'un sinus pleine échelle après fenêtre de Hann
  for (let b = 0; b < NB; b++) {
    let p = 0;
    for (let k = edges[b]; k < edges[b + 1]; k++) { const m = re[k] * re[k] + im[k] * im[k]; if (m > p) p = m; }
    let db = 10 * Math.log10(p / (ref * ref) + 1e-12);
    db += 3 * Math.log2(edges[b] * RATE / N / 1000); // +3 dB/octave : les aigus restent visibles
    out[b] = db;
  }
  return out;
}

// Gain automatique : la barre pleine correspond à la crête des dernières secondes,
// donc l'affichage ne dépend pas du volume de la TV ou du téléphone.
function makeAgc() {
  let peak = MIN_PEAK_DB;
  return function (db) {
    let max = -Infinity;
    for (let b = 0; b < NB; b++) if (db[b] > max) max = db[b];
    const out = new Uint8Array(NB);
    if (max < SILENCE_DB) return out;
    peak = Math.max(peak - AGC_FALL_DB, max, MIN_PEAK_DB);
    for (let b = 0; b < NB; b++) {
      const v = Math.round(255 * (db[b] - (peak - RANGE_DB)) / RANGE_DB);
      out[b] = v < 0 ? 0 : (v > 255 ? 255 : v);
    }
    return out;
  };
}

// Sans état, pour les tests : bandes 0..255 avec la crête de la trame comme référence
function computeBands(samples) { return makeAgc()(bandsDb(samples)); }

module.exports = { computeBands, bandsDb, makeAgc, N, NB, RATE, edges };
if (require.main !== module) return;

/* ---------- capture ---------- */

const http = require('http');
const spawn = require('child_process').spawn;

const clients = new Set();
let rec = null, stopTimer = null, retryTimer = null;
const ring = new Float64Array(N);
let ringPos = 0, sinceLast = 0, carry = null;
const win = new Float64Array(N);
const agc = makeAgc();

function broadcast(line) { clients.forEach(res => res.write(line)); }

function onPcm(buf) {
  if (carry) { buf = Buffer.concat([carry, buf]); carry = null; }
  const usable = buf.length - (buf.length % 4);
  if (usable < buf.length) carry = buf.slice(usable);
  for (let i = 0; i < usable; i += 4) {
    ring[ringPos] = (buf.readInt16LE(i) + buf.readInt16LE(i + 2)) / 65536; // mono, [-1, 1]
    ringPos = (ringPos + 1) % N;
    if (++sinceLast >= HOP) {
      sinceLast = 0;
      for (let j = 0; j < N; j++) win[j] = ring[(ringPos + j) % N];
      broadcast('data: ' + Buffer.from(agc(bandsDb(win))).toString('hex') + '\n\n');
    }
  }
}

function startCapture() {
  clearTimeout(stopTimer); stopTimer = null;
  if (rec || retryTimer) return;
  rec = spawn('arecord', ['-q', '-D', DEVICE, '-f', 'S16_LE', '-c', '2', '-r', String(RATE),
    '-t', 'raw', '-B', '60000', '-F', '10000'], { stdio: ['ignore', 'pipe', 'ignore'] });
  rec.stdout.on('data', onPcm);
  const r = rec;
  rec.on('error', () => {});
  rec.on('exit', () => {
    if (rec !== r) return;
    rec = null;
    if (clients.size) retryTimer = setTimeout(() => { retryTimer = null; if (clients.size) startCapture(); }, 3000);
  });
}

function stopCaptureSoon() {
  if (stopTimer) return;
  stopTimer = setTimeout(() => {
    stopTimer = null;
    if (clients.size || !rec) return;
    const r = rec; rec = null; r.kill();
  }, 2000);
}

http.createServer((req, res) => {
  if (req.url !== '/bands') { res.writeHead(404); res.end(); return; }
  req.socket.setNoDelay(true); // pas d'algorithme de Nagle : chaque trame part immédiatement
  res.writeHead(200, {
    'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache',
    'Connection': 'keep-alive', 'Access-Control-Allow-Origin': '*'
  });
  res.write('retry: 3000\n\n');
  clients.add(res);
  startCapture();
  req.on('close', () => { clients.delete(res); if (!clients.size) stopCaptureSoon(); });
}).listen(PORT, '127.0.0.1');

setInterval(() => broadcast(': ping\n\n'), 15000);
process.on('SIGTERM', () => { if (rec) rec.kill(); process.exit(0); });
