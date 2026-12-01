// Generator ikon do menu traya (PNG 16 px + @2x 32 px) z geometrii ikon Lucide.
// Uruchomienie: npx electron --no-sandbox scripts/tray-icons-gen
// Wynik: resources/icons/tray/*.png (kopiowane do paczki razem z resources/icons).
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const COLOR = '#a855f7'; // akcent (fuchsia/mid) - czytelny na jasnym i ciemnym menu
const OUT = path.join(__dirname, '..', '..', 'resources', 'icons', 'tray');
const S = `fill="none" stroke="${COLOR}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"`;
const F = `fill="${COLOR}" stroke="${COLOR}" stroke-width="2" stroke-linejoin="round"`;
const ICONS = {
  play: `<polygon ${F} points="6 3 20 12 6 21 6 3"/>`,
  pause: `<rect ${F} width="4" height="16" x="6" y="4" rx="1"/><rect ${F} width="4" height="16" x="14" y="4" rx="1"/>`,
  previous: `<polygon ${F} points="19 20 9 12 19 4 19 20"/><line ${S} x1="5" x2="5" y1="19" y2="5"/>`,
  next: `<polygon ${F} points="5 4 15 12 5 20 5 4"/><line ${S} x1="19" x2="19" y1="5" y2="19"/>`,
  window: `<rect ${S} x="2" y="4" width="20" height="16" rx="2"/><path ${S} d="M2 8h20M6 4v4M10 4v4"/>`,
  quit: `<path ${S} d="M18.36 6.64a9 9 0 1 1-12.73 0"/><line ${S} x1="12" x2="12" y1="2" y2="12"/>`,
  music: `<path ${S} d="M9 18V5l12-2v13"/><circle ${S} cx="6" cy="18" r="3"/><circle ${S} cx="18" cy="16" r="3"/>`,
  artist: `<path ${S} d="m12 8-9.04 9.06a2.82 2.82 0 1 0 3.98 3.98L16 12"/><circle ${S} cx="17" cy="7" r="5"/>`,
};

app.whenReady().then(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const win = new BrowserWindow({ show: false });
  await win.loadURL('data:text/html,<canvas id=c></canvas>');
  for (const [name, body] of Object.entries(ICONS)) {
    for (const [size, suffix] of [[16, ''], [32, '@2x']]) {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 24 24">${body}</svg>`;
      const data = await win.webContents.executeJavaScript(`new Promise((res, rej) => {
        const img = new Image();
        img.onload = () => { const c = document.getElementById('c'); c.width = c.height = ${size};
          const x = c.getContext('2d'); x.clearRect(0, 0, ${size}, ${size}); x.drawImage(img, 0, 0, ${size}, ${size}); res(c.toDataURL('image/png')); };
        img.onerror = rej;
        img.src = 'data:image/svg+xml;base64,' + btoa(${JSON.stringify(svg)});
      })`);
      fs.writeFileSync(path.join(OUT, `${name}${suffix}.png`), Buffer.from(data.split(',')[1], 'base64'));
    }
  }
  console.log('Ikony traya zapisane w', OUT);
  app.quit();
});
