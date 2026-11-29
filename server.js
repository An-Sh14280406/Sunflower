const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 8000;

// Load portrait data to precalculate terminal frames
const dataPath = path.join(__dirname, 'portrait-data.js');
let frames = [];

try {
  const content = fs.readFileSync(dataPath, 'utf8');
  const jsonStr = content.split('window.PORTRAIT_DATA = ')[1].replace(/;\s*$/, '');
  const data = JSON.parse(jsonStr);

  const T_COLS = 68;
  const T_ROWS = 38;
  const cells = data.cells;
  const ramp = data.ramp;

  for (let f = 0; f < 36; f++) {
    const t = f * 0.12;
    const grid = Array.from({ length: T_ROWS }, () => new Array(T_COLS).fill(' '));
    const liveBreath = Math.sin(t * 1.5) * 0.5;
    const blink = (2.2 < (t % 3.6) && (t % 3.6) < 2.45) ? 1.0 : 0.0;

    for (let i = 0; i < cells.length; i++) {
      const c = cells[i][0];
      const r = cells[i][1];
      let idx = cells[i][2];
      const reg = cells[i][4];
      const hw = cells[i][5] / 100.0;
      const hs = cells[i][6];

      let ox = 0.0;
      let oy = 0.0;

      if (reg === 1) { // hair
        ox = Math.sin(r * 0.03 - t * 2.5 + hs * 0.7) * 2.2 * hw;
        oy = Math.cos(r * 0.03 - t * 2.5) * 0.8 * hw;
      } else if (reg === 5) { // peace sign hand
        oy = Math.sin(t * 1.5 - 0.4) * 0.6;
      } else if (reg === 7) { // stickers
        oy = Math.sin(t * 3.0 + hs) * 0.7;
      } else if (reg === 3 || reg === 4) { // eyes
        oy = liveBreath * 0.4;
        if (blink > 0.5) idx = 4;
      }

      const tc = Math.round((c + ox) * (T_COLS - 1) / 123.0);
      const tr = Math.round((r + oy) * (T_ROWS - 1) / 123.0);

      if (tc >= 0 && tc < T_COLS && tr >= 0 && tr < T_ROWS) {
        const char = ramp[idx] || ramp[ramp.length - 1];
        if (char !== ' ') grid[tr][tc] = char;
      }
    }

    // Color frame with soft cyan/silver ANSI colors
    const frameBody = grid.map(row => row.join('')).join('\n');
    frames.push(`\x1b[2J\x1b[H\x1b[38;5;153m${frameBody}\x1b[0m\n\x1b[90m✨ Living ASCII Portrait by Shikhar (Press Ctrl+C to exit)\x1b[0m\n`);
  }
  console.log(`Pre-generated ${frames.length} terminal animation frames.`);
} catch (e) {
  console.error('Error generating frames:', e);
}

const MIME_TYPES = {
  '.html': 'text/html',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.json': 'application/json'
};

const server = http.createServer((req, res) => {
  const ua = req.headers['user-agent'] || '';
  const isCurl = ua.includes('curl') || ua.includes('Wget') || req.url === '/live' || req.url === '/terminal';

  // If requested via terminal (curl)
  if (isCurl) {
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Transfer-Encoding': 'chunked',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive'
    });

    let frameIdx = 0;
    const interval = setInterval(() => {
      if (res.writableEnded || res.destroyed) {
        clearInterval(interval);
        return;
      }
      res.write(frames[frameIdx]);
      frameIdx = (frameIdx + 1) % frames.length;
    }, 90);

    req.on('close', () => {
      clearInterval(interval);
    });
    return;
  }

  // Otherwise, serve static web files
  let reqPath = req.url.split('?')[0];
  if (reqPath === '/') reqPath = '/index.html';

  const filePath = path.join(__dirname, reqPath);
  const ext = path.extname(filePath);
  const contentType = MIME_TYPES[ext] || 'text/plain';

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('404 Not Found');
      return;
    }
    res.writeHead(200, { 'Content-Type': contentType });
    res.end(data);
  });
});

server.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
  console.log(`Terminal stream available via: curl http://localhost:${PORT}`);
});
