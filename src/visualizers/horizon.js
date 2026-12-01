// ─── Horyzont ───────────────────────────────────────────────────
// Synthwave'owy krajobraz w kolorach motywu:
//  - niebo z migoczącymi gwiazdami (wysokie tony),
//  - słońce z poziomymi pasami, które rozszerzają się na basie,
//  - symetryczne góry na horyzoncie rysowane z widma,
//  - perspektywiczna siatka podłogi, która płynie do widza szybciej
//    przy mocniejszym basie i rozbłyskuje na uderzeniach.
import { parseRgb, mix, rgba, smoothValue, bandAverage, WHITE, BLACK } from './colors';

const STAR_COUNT = 90;
const MOUNTAIN_POINTS = 48;
const GRID_ROWS = 16;
const GRID_COLS = 14;

export function createHorizon() {
  const stars = Array.from({ length: STAR_COUNT }, () => ({
    x: Math.random(),
    y: Math.random() * 0.55,
    s: Math.random() * 1.4 + 0.3,
    ph: Math.random() * Math.PI * 2,
    sp: Math.random() * 1.5 + 0.5,
  }));
  const far = new Float32Array(MOUNTAIN_POINTS);
  const near = new Float32Array(MOUNTAIN_POINTS);
  const jitter = Array.from({ length: MOUNTAIN_POINTS }, () => 0.6 + Math.random() * 0.4);
  let bassS = 0, midS = 0, trebleS = 0;
  let prevBass = 0;
  let flash = 0;
  let scroll = 0;
  let lastT = null;

  return function draw(ctx, f) {
    const { w, h, t, freqBuf, playing } = f;
    const c1 = parseRgb(f.accentRgb);
    const c2 = parseRgb(f.accentRgb2);
    const c3 = parseRgb(f.accentRgb3 || f.accentRgb2);
    const starCol = mix(WHITE, c3, 0.35);
    const dt = lastT == null ? 0.033 : Math.min(0.1, t - lastT);
    lastT = t;

    const bass = playing ? bandAverage(freqBuf, 0, 6) : 0.06;
    const mid = playing ? bandAverage(freqBuf, 8, 40) : 0.06;
    const treble = playing ? bandAverage(freqBuf, 40, freqBuf.length) : 0.04;
    bassS = smoothValue(bassS, bass, 0.55, 0.1);
    midS = smoothValue(midS, mid, 0.4, 0.08);
    trebleS = smoothValue(trebleS, treble, 0.5, 0.15);
    if (playing && bass - prevBass > 0.07) flash = 1;
    prevBass = bass;
    flash *= 0.88;

    const horizonY = h * 0.6;
    const cx = w / 2;

    // ── 1. Niebo ─────────────────────────────────────────────────
    const sky = ctx.createLinearGradient(0, 0, 0, horizonY);
    sky.addColorStop(0, rgba(mix(c2, BLACK, 0.88), 1));
    sky.addColorStop(0.6, rgba(mix(c2, BLACK, 0.68), 1));
    sky.addColorStop(1, rgba(mix(c1, BLACK, 0.4), 1));
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, w, horizonY);

    for (const s of stars) {
      const tw = 0.5 + 0.5 * Math.sin(t * s.sp * (1 + trebleS * 4) + s.ph);
      ctx.fillStyle = rgba(starCol, 0.15 + tw * (0.35 + trebleS * 0.8));
      ctx.fillRect(s.x * w, s.y * h, s.s, s.s);
    }

    // ── 2. Słońce ────────────────────────────────────────────────
    const sunR = Math.min(w, h) * 0.2 * (1 + bassS * 0.06);
    const sunY = horizonY - sunR * 0.45;
    const glow = ctx.createRadialGradient(cx, sunY, sunR * 0.6, cx, sunY, sunR * 2.6);
    glow.addColorStop(0, rgba(c1, 0.28 + bassS * 0.25));
    glow.addColorStop(1, rgba(c1, 0));
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, w, horizonY);

    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, w, horizonY);
    ctx.clip();
    ctx.beginPath();
    ctx.arc(cx, sunY, sunR, 0, Math.PI * 2);
    ctx.clip();
    const sunGrad = ctx.createLinearGradient(0, sunY - sunR, 0, sunY + sunR);
    sunGrad.addColorStop(0, rgba(mix(mix(c1, WHITE, 0.5), c3, 0.45), 1)); // szczyt słońca w kolorze dodatkowym
    sunGrad.addColorStop(0.55, rgba(mix(c1, WHITE, 0.1), 1));
    sunGrad.addColorStop(1, rgba(c2, 1));
    ctx.fillStyle = sunGrad;
    // Dolna połowa w pasy, przerwy rosną ku dołowi i z basem
    const top = sunY - sunR;
    const stripeStart = sunY - sunR * 0.1;
    ctx.fillRect(cx - sunR, top, sunR * 2, stripeStart - top);
    let y = stripeStart;
    let band = 0;
    const drift = (t * 12) % 1;
    while (y < sunY + sunR) {
      const gap = (1.5 + band * 1.3) * (1 + bassS * 1.2);
      const thick = Math.max(2, sunR * 0.11 - band * 1.4);
      ctx.fillRect(cx - sunR, y + drift * 2, sunR * 2, thick);
      y += thick + gap;
      band++;
    }
    ctx.restore();

    // ── 3. Góry z widma (symetryczne) ────────────────────────────
    const usable = Math.floor(freqBuf.length * 0.6);
    for (let i = 0; i < MOUNTAIN_POINTS; i++) {
      // Środek (przy słońcu) niski, krawędzie wyższe; lewa i prawa połowa lustrzane
      const half = MOUNTAIN_POINTS / 2;
      const d = Math.abs(i - (half - 0.5)) / half; // 0 w środku, 1 na krawędzi
      const bin = Math.floor((1 - d) * usable * 0.9);
      const v = playing ? freqBuf[bin] / 255 : 0.15 + 0.05 * Math.sin(t * 0.5 + i);
      const shape = 0.25 + d * 0.75;
      far[i] = smoothValue(far[i], v * shape * jitter[i], 0.35, 0.06);
      near[i] = smoothValue(near[i], v * shape * (1.3 - jitter[i] * 0.4), 0.5, 0.1);
    }
    const drawRange = (arr, scale, fill, edge) => {
      ctx.beginPath();
      ctx.moveTo(0, horizonY);
      for (let i = 0; i < MOUNTAIN_POINTS; i++) {
        const x = (i / (MOUNTAIN_POINTS - 1)) * w;
        ctx.lineTo(x, horizonY - arr[i] * scale);
      }
      ctx.lineTo(w, horizonY);
      ctx.closePath();
      ctx.fillStyle = fill;
      ctx.fill();
      ctx.strokeStyle = edge;
      ctx.lineWidth = 1.5;
      ctx.stroke();
    };
    drawRange(far, h * 0.26, rgba(mix(c2, BLACK, 0.75), 0.95), rgba(c2, 0.55));
    drawRange(near, h * 0.16, rgba(mix(c1, BLACK, 0.85), 1), rgba(mix(c1, WHITE, 0.2), 0.8 + flash * 0.2));

    // ── 4. Podłoga z siatką ──────────────────────────────────────
    const floor = ctx.createLinearGradient(0, horizonY, 0, h);
    floor.addColorStop(0, rgba(mix(c1, BLACK, 0.7), 1));
    floor.addColorStop(1, rgba(mix(c2, BLACK, 0.92), 1));
    ctx.fillStyle = floor;
    ctx.fillRect(0, horizonY, w, h - horizonY);

    // Odbicie słońca na podłodze
    const refl = ctx.createRadialGradient(cx, horizonY, 0, cx, horizonY, sunR * 2.2);
    refl.addColorStop(0, rgba(c1, 0.3 + bassS * 0.2));
    refl.addColorStop(1, rgba(c1, 0));
    ctx.fillStyle = refl;
    ctx.fillRect(0, horizonY, w, h - horizonY);

    const gridCol = mix(mix(c1, WHITE, 0.15), c3, flash * 0.6); // rozbłysk na basie w kolorze dodatkowym
    const floorH = h - horizonY;
    scroll = (scroll + dt * (0.35 + bassS * 2.2)) % 1;

    // Linie poziome: perspektywa 1/z, przesuwają się do widza
    for (let r = 0; r < GRID_ROWS; r++) {
      const z = (r + 1 - scroll) / GRID_ROWS; // 0..1, mniejsze = bliżej horyzontu
      const p = z * z;
      const ly = horizonY + p * floorH;
      ctx.strokeStyle = rgba(gridCol, 0.08 + p * (0.55 + flash * 0.35));
      ctx.lineWidth = 0.6 + p * 1.8;
      ctx.beginPath();
      ctx.moveTo(0, ly);
      ctx.lineTo(w, ly);
      ctx.stroke();
    }
    // Linie zbiegające się w środku horyzontu
    for (let c = -GRID_COLS; c <= GRID_COLS; c++) {
      const xb = cx + (c / GRID_COLS) * w * 1.6;
      ctx.strokeStyle = rgba(gridCol, 0.18 + flash * 0.3);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(cx + (c / GRID_COLS) * w * 0.06, horizonY);
      ctx.lineTo(xb, h);
      ctx.stroke();
    }

    // Świecąca linia horyzontu
    const hl = ctx.createLinearGradient(0, 0, w, 0);
    hl.addColorStop(0, rgba(c2, 0));
    hl.addColorStop(0.5, rgba(mix(c3, WHITE, 0.4), 0.9));
    hl.addColorStop(1, rgba(c2, 0));
    ctx.fillStyle = hl;
    ctx.fillRect(0, horizonY - 1, w, 2 + midS * 2);
  };
}
