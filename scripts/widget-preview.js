'use strict';

/*
 * Renders the widget with sample cars: node scripts/widget-preview.js <empty output folder>
 * Writes sheet.png there to look at, and the two store previews to widgets/car: drawings, because
 * Athom wants simple shapes without text there (guideline 1.10).
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const [, , out] = process.argv;
const html = fs.readFileSync(path.join(ROOT, 'widgets/car/public/index.html'), 'utf8');
const base = {
  name: 'BMW i4',
  available: true,
  lock: 'secured',
  open: [],
  closed: true,
  range: 412,
  electricRange: null,
  battery: 78,
  fuel: null,
  litres: null,
  charging: 'plugged_in_charging',
  power: 11,
  minutes: 95,
  tyresLow: false,
  alarm: false,
  dataAt: new Date().setHours(9, 41, 0, 0),
};
const CASES = [
  base,
  {
    ...base, name: 'MINI Countryman S ALL4', battery: null, fuel: 11, range: 81, charging: null, lock: 'unlocked', open: ['door_driver', 'boot'], closed: false, tyresLow: true,
  },
  {
    ...base, name: 'BMW 330e Touring with a very long name', fuel: 60, litres: 24, range: 520, electricRange: 48, charging: 'plugged_in', dataAt: Date.now() - 3 * 86400000,
  },
  {
    ...base, name: 'MINI Cooper', battery: null, fuel: null, litres: 8, range: 121, charging: null, available: false, closed: false, lockAt: Date.now() - 9 * 86400000,
  },
  { error: 'pick_car' },
];

const page = (car, dark, lang) => html.replace('</head>', `<style>
  body { --homey-font-size-small: 14px; --homey-font-size-default: 17px; --homey-text-color-light: ${dark ? '#a0a4ab' : '#646870'};
    padding: 16px; font: 17px/1.4 Roboto, sans-serif; color: ${dark ? '#fff' : '#111'}; background: ${dark ? '#1c1c1e' : '#fff'}; }
  </style></head>`)
  .replace('class="homey-widget"', `class="homey-widget ${dark ? 'homey-dark-mode' : ''}"`)
  .replace('</body>', `<script>
    var L = ${fs.readFileSync(path.join(ROOT, `locales/${lang}.json`), 'utf8')};
    onHomeyReady({ __: function (k, v) { return k.split('.').reduce(function (o, p) { return o[p]; }, L)
      .replace(/__(\\w+)__/g, function (_, n) { return v[n]; }); },
      getSettings: function () { return {}; }, api: function () { return Promise.resolve(${JSON.stringify(car)}); },
      setHeight: function () {}, ready: function () {} });
  </script></body>`);

const frame = (car, dark, lang) => `<iframe style="width:360px;height:270px;border:0;border-radius:20px" srcdoc="${page(car, dark, lang).replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"></iframe>`;

function shoot(name, width, height, body, file) {
  const source = path.join(out, `${name}.html`);
  fs.writeFileSync(source, `<!doctype html><meta charset="utf-8"><body style="margin:0">${body}`);
  execFileSync('google-chrome', ['--headless=new', '--disable-gpu', `--user-data-dir=${path.join(out, `profile-${name}`)}`, '--hide-scrollbars', '--default-background-color=00000000',
    `--window-size=${width},${height}`, `--screenshot=${file}`, '--virtual-time-budget=3000', `file://${source}`], { stdio: 'ignore', timeout: 40000 });
}

/** The widget as shapes: a name, a closed lock, the range, a level and two lines. */
function drawing(dark) {
  const [card, strong, soft, track, level, good] = dark
    ? ['#2a2a2e', '#a6a9b0', '#5b5f66', '#44474d', '#82b1ea', '#69db7c'] : ['#ffffff', '#6b7078', '#c9cdd3', '#e6e8eb', '#1f4e8c', '#237032'];
  const bar = (x, y, width, height, fill) => `<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="${height / 2}" fill="${fill}"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024" style="display:block">
    <defs><filter id="s" x="-20%" y="-20%" width="140%" height="140%"><feDropShadow dx="0" dy="12" stdDeviation="24" flood-opacity=".18"/></filter></defs>
    <rect x="112" y="232" width="800" height="560" rx="64" fill="${card}" filter="url(#s)"/>
    ${bar(176, 304, 300, 36, strong)}
    <path d="M800 312v-18a28 28 0 0 1 56 0v18" fill="none" stroke="${good}" stroke-width="12"/><rect x="784" y="308" width="88" height="66" rx="14" fill="${good}"/>
    ${bar(176, 416, 220, 76, strong)}${bar(424, 456, 170, 30, soft)}
    ${bar(176, 556, 672, 32, track)}${bar(176, 556, 500, 32, level)}
    ${bar(176, 644, 360, 28, soft)}${bar(176, 700, 250, 28, soft)}
  </svg>`;
}

for (const dark of [false, true]) {
  const name = dark ? 'dark' : 'light';
  shoot(name, 1024, 1024, drawing(dark), path.join(ROOT, `widgets/car/preview-${name}.png`));
}
const LANGUAGES = ['en', 'nl', 'de', 'fr', 'es'];
const all = CASES.flatMap((car, i) => LANGUAGES.map((lang, j) => frame(car, (i + j) % 2 === 1, lang))).join('');
const grid = 'display:grid;grid-template-columns:repeat(5,360px);gap:16px;padding:16px;background:#888';
shoot('sheet', 1896, CASES.length * 286 + 16, `<div style="${grid}">${all}</div>`, path.join(out, 'sheet.png'));
