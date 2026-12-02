// Capture d'écran de dev/preview.html en 1920x1080. Usage : node dev/shot.js out.png [query]
// Nécessite le paquet "playwright" (NODE_PATH vers un node_modules qui le contient).
const { firefox } = require('playwright');
const path = require('path');
(async () => {
  const out = process.argv[2] || 'shot.png';
  const query = process.argv[3] || '';
  const b = await firefox.launch();
  const p = await b.newPage({ viewport: { width: 1920, height: 1080 } });
  const errors = [];
  p.on('pageerror', e => errors.push(e.message));
  await p.goto('file://' + path.resolve(__dirname, 'preview.html') + (query ? '?' + query : ''));
  await p.waitForTimeout(6000);
  const st = await p.evaluate(() => ({
    lines: window.__btlyrics.state.lines.length, cur: window.__btlyrics.state.cur,
    msg: window.__btlyrics.state.msg, cover: document.querySelector('#btl .btl-cover img').src,
    calls: window.__mock.calls.map(c => c[0]),
  }));
  console.log(JSON.stringify(st), errors.length ? 'ERREURS: ' + errors.join(' | ') : 'sans erreur JS');
  await p.screenshot({ path: out });
  await b.close();
})();
