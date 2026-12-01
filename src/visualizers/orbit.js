// ─── Orbita ─────────────────────────────────────────────────────
// Odtworzenie dawnej wizualizacji autora (bez napisów):
//  - tło: mgławica wychylająca się o 90° w lewo i w prawo, w tempie
//    napędzanym przez najwyższe tony, z dryfującymi wewnątrz obłokami,
//  - pozioma „fala pioruna” przez cały ekran, skacząca w rytm muzyki,
//  - pełne koło na środku i przylegający do niego pierścień postępu
//    pulsują razem na średnich tonach (słabsze tony = mniejsze),
//  - pierścień: pełne 360° = cały utwór, wypełnienie = postęp (5% utworu
//    to 5% obwodu), z poświatą i przesuwającym się refleksem; dla radia
//    kręci się wolny segment,
//  - słupki spektrum na dole, skaczące z basem i wygaszane, gdy są niskie.
import { parseRgb, mix, rgba, smoothValue, bandAverage, WHITE, BLACK } from './colors';

const BAR_COUNT = 64;
const WAVE_POINTS = 96;
const GOLD = [214, 168, 108];

export function createOrbit() {
  const bars = new Float32Array(BAR_COUNT);
  const wave = new Float32Array(WAVE_POINTS);
  const spikes = new Float32Array(WAVE_POINTS);
  let midS = 0;
  let bassS = 0;
  let prevBass = 0;
  let spin = 0;
  let trebleS = 0;
  let swing = 0;
  let lastT = null;
  let pulse = 1;
  let shownProgress = 0;

  const clouds = Array.from({ length: 4 }, (_, i) => ({
    x: 0.2 + Math.random() * 0.6,
    y: 0.2 + Math.random() * 0.6,
    r: 0.35 + Math.random() * 0.25,
    sx: (Math.random() - 0.5) * 0.25,
    sy: (Math.random() - 0.5) * 0.25,
    phase: Math.random() * Math.PI * 2,
    colorIdx: i % 3,
  }));

  return function draw(ctx, f) {
    const { w, h, t, freqBuf, timeBuf, playing, progress } = f;
    const c1 = parseRgb(f.accentRgb);
    const c2 = parseRgb(f.accentRgb2);
    const c3 = parseRgb(f.accentRgb3 || f.accentRgb2);
    const minDim = Math.min(w, h);

    const bass = playing ? bandAverage(freqBuf, 0, 6) : 0.05;
    const mid = playing ? bandAverage(freqBuf, 8, 40) : 0.05;
    const treble = playing ? bandAverage(freqBuf, 40, freqBuf.length) : 0.02;
    bassS = smoothValue(bassS, bass, 0.5, 0.1);
    midS = smoothValue(midS, mid, 0.45, 0.08);

    // ── 1. Mgławica: wychyla się o 90° w lewo i w prawo ─────────────
    // Tempo wahania napędzają najwyższe tony: przy spokojnej muzyce tło
    // kołysze się powoli, przy jasnych, wysokich partiach wyraźnie szybciej.
    const dt = lastT == null ? 0.033 : Math.min(0.1, t - lastT);
    lastT = t;
    trebleS = smoothValue(trebleS, treble, 0.3, 0.05);
    swing += dt * (0.12 + trebleS * 4.5);
    const angle = Math.sin(swing) * (Math.PI / 2); // -90°..+90°, 0° = poziomo
    const cx = w / 2, cy = h / 2;
    const reach = Math.hypot(w, h) / 2;
    const dx = Math.cos(angle) * reach, dy = Math.sin(angle) * reach;
    const bg = ctx.createLinearGradient(cx - dx, cy - dy, cx + dx, cy + dy);
    bg.addColorStop(0, rgba(mix(c1, BLACK, 0.55), 1));
    bg.addColorStop(0.5, rgba(mix(mix(c1, c2, 0.5), BLACK, 0.78), 1));
    bg.addColorStop(1, rgba(mix(c2, BLACK, 0.5), 1));
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    // Animowane obłoki wewnątrz mgławicy
    for (const cl of clouds) {
      const px = (cl.x + Math.sin(t * 0.07 + cl.phase) * cl.sx) * w;
      const py = (cl.y + Math.cos(t * 0.06 + cl.phase) * cl.sy) * h;
      const r = cl.r * Math.max(w, h) * (1 + bassS * 0.15);
      const col = [c1, c2, c3][cl.colorIdx];
      const g = ctx.createRadialGradient(px, py, 0, px, py, r);
      g.addColorStop(0, rgba(mix(col, WHITE, 0.1), 0.16 + midS * 0.12));
      g.addColorStop(1, rgba(col, 0));
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, w, h);
    }

    // ── 2. Fala pioruna ───────────────────────────────────────────
    const waveY = h * 0.45;
    const amp = h * (0.05 + midS * 0.14);
    const chunk = timeBuf.length / WAVE_POINTS;
    const bassHit = playing && bass - prevBass > 0.08;
    prevBass = bass;
    for (let i = 0; i < WAVE_POINTS; i++) {
      let target;
      if (playing) {
        let s = 0;
        const from = Math.floor(i * chunk);
        for (let k = 0; k < chunk; k++) s += timeBuf[from + k] - 128;
        target = (s / chunk / 128) * 3.2;
      } else {
        target = Math.sin(t * 0.9 + i * 0.12) * 0.15;
      }
      wave[i] += (target - wave[i]) * 0.35;
      if (bassHit && Math.random() < 0.12) spikes[i] = (Math.random() - 0.5) * 1.6;
      spikes[i] *= 0.82;
    }
    const waveCol = mix(c3, WHITE, 0.3); // fala pioruna w kolorze dodatkowym motywu
    const tracePath = () => {
      ctx.beginPath();
      for (let i = 0; i < WAVE_POINTS; i++) {
        const x = (i / (WAVE_POINTS - 1)) * w;
        const y = waveY + Math.max(-1.4, Math.min(1.4, wave[i] + spikes[i])) * amp;
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
    };
    ctx.lineJoin = 'round';
    tracePath();
    ctx.strokeStyle = rgba(waveCol, 0.12 + midS * 0.2);
    ctx.lineWidth = 7;
    ctx.stroke();
    ctx.strokeStyle = rgba(waveCol, 0.75);
    ctx.lineWidth = 1.6;
    ctx.stroke();

    // ── 3. Koło i pierścień jako jedna całość, pulsują na średnich tonach ──
    // Słabsze średnie tony = mniejsze koło; pulsowanie jest wygładzone, żeby
    // zmiana rozmiaru była płynna, a nie skokowa.
    pulse += ((0.84 + midS * 0.3) - pulse) * 0.18;
    const baseR = minDim * 0.23;
    const circleR = baseR * pulse;
    const circleCol = mix(GOLD, c1, 0.1);
    const cg = ctx.createRadialGradient(cx - circleR * 0.3, cy - circleR * 0.3, circleR * 0.1, cx, cy, circleR);
    cg.addColorStop(0, rgba(mix(circleCol, WHITE, 0.12), 0.8));
    cg.addColorStop(1, rgba(mix(circleCol, BLACK, 0.15), 0.7));
    ctx.beginPath();
    ctx.arc(cx, cy, circleR, 0, Math.PI * 2);
    ctx.fillStyle = cg;
    ctx.fill();

    // ── 4. Pierścień postępu przylegający do koła ────────────────
    const ringW = Math.max(4, minDim * 0.011) * (0.9 + pulse * 0.15);
    const ringR = circleR + ringW / 2 + 1; // przylega do krawędzi koła
    const start = -Math.PI / 2;

    // Tor pierścienia
    ctx.beginPath();
    ctx.arc(cx, cy, ringR, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(255,255,255,0.10)';
    ctx.lineWidth = ringW;
    ctx.stroke();

    // Wygładzony postęp: płynne wypełnianie, a po zmianie utworu płynne
    // „zwinięcie” paska do zera zamiast skoku.
    let arcFrom = start, arcTo;
    if (progress == null) {
      spin += 0.012;
      arcFrom = start + spin;
      arcTo = arcFrom + Math.PI * 0.5;
    } else {
      const target = Math.max(0, Math.min(1, progress));
      shownProgress += (target - shownProgress) * (Math.abs(target - shownProgress) > 0.02 ? 0.12 : 0.35);
      arcTo = start + shownProgress * Math.PI * 2;
    }

    if (arcTo > arcFrom + 0.002) {
      let stroke;
      if (ctx.createConicGradient) {
        stroke = ctx.createConicGradient(start, cx, cy);
        stroke.addColorStop(0, rgba(c1, 1));
        stroke.addColorStop(0.45, rgba(c2, 1));
        stroke.addColorStop(0.8, rgba(c3, 1));
        stroke.addColorStop(1, rgba(c1, 1));
      } else {
        stroke = rgba(c1, 1);
      }
      const glowCol = mix(c1, c2, 0.5);
      const glowBoost = 0.7 + midS * 0.8;
      ctx.lineCap = 'round';

      // Poświata: kilka coraz szerszych, coraz słabszych warstw (miękki blur)
      for (const [mul, alpha] of [[5.5, 0.06], [3.6, 0.1], [2.2, 0.18]]) {
        ctx.beginPath();
        ctx.arc(cx, cy, ringR, arcFrom, arcTo);
        ctx.strokeStyle = rgba(glowCol, alpha * glowBoost);
        ctx.lineWidth = ringW * mul;
        ctx.stroke();
      }

      // Właściwy pasek z rozmytą, świecącą krawędzią
      ctx.save();
      ctx.shadowColor = rgba(mix(glowCol, WHITE, 0.2), 0.9);
      ctx.shadowBlur = ringW * 2.5 * glowBoost;
      ctx.beginPath();
      ctx.arc(cx, cy, ringR, arcFrom, arcTo);
      ctx.strokeStyle = stroke;
      ctx.lineWidth = ringW;
      ctx.stroke();
      ctx.restore();

      // Animacja: jasny refleks przesuwający się wzdłuż wypełnionej części
      const len = arcTo - arcFrom;
      if (len > 0.3) {
        const head = arcFrom + ((t * 0.35) % 1) * len;
        const tail = Math.max(arcFrom, head - Math.min(0.5, len * 0.25));
        const sheen = ctx.createLinearGradient(
          cx + Math.cos(tail) * ringR, cy + Math.sin(tail) * ringR,
          cx + Math.cos(head) * ringR, cy + Math.sin(head) * ringR);
        sheen.addColorStop(0, 'rgba(255,255,255,0)');
        sheen.addColorStop(1, 'rgba(255,255,255,0.55)');
        ctx.beginPath();
        ctx.arc(cx, cy, ringR, tail, head);
        ctx.strokeStyle = sheen;
        ctx.lineWidth = ringW * 0.55;
        ctx.stroke();
      }

      // Miękki rozbłysk na czole paska (bez twardej kropki)
      const hx = cx + Math.cos(arcTo) * ringR;
      const hy = cy + Math.sin(arcTo) * ringR;
      const hg = ctx.createRadialGradient(hx, hy, 0, hx, hy, ringW * 3.5);
      hg.addColorStop(0, rgba(mix(c2, WHITE, 0.35), 0.45 * glowBoost));
      hg.addColorStop(1, rgba(c2, 0));
      ctx.fillStyle = hg;
      ctx.fillRect(hx - ringW * 4, hy - ringW * 4, ringW * 8, ringW * 8);
      ctx.lineCap = 'butt';
    }

    // ── 5. Słupki na dole (bas) ──────────────────────────────────
    const usable = Math.floor(freqBuf.length * 0.7);
    const maxH = h * 0.34;
    const barW = w / BAR_COUNT;
    const bassBoost = 0.55 + bassS * 0.8;
    for (let i = 0; i < BAR_COUNT; i++) {
      // Rozkład logarytmiczny: więcej słupków dla niskich częstotliwości
      const a = Math.pow(i / BAR_COUNT, 1.6) * usable;
      const b = Math.pow((i + 1) / BAR_COUNT, 1.6) * usable;
      const target = playing ? Math.min(1, bandAverage(freqBuf, a, b + 1) * bassBoost) : 0.04 + 0.02 * Math.sin(t + i * 0.3);
      bars[i] = smoothValue(bars[i], target, 0.65, 0.14);
      const v = bars[i];
      const bh = Math.max(2, v * maxH);
      // Gradient motywu w poprzek, szczyty podbarwione kolorem dodatkowym
      const col = mix(mix(c1, c2, i / (BAR_COUNT - 1)), c3, Math.max(0, (v - 0.6) / 0.4) * 0.7);
      // Im niższy słupek, tym bardziej wygaszony
      ctx.fillStyle = rgba(col, 0.15 + v * 0.85);
      ctx.fillRect(i * barW + 0.5, h - bh, Math.max(1, barW - 1.5), bh);
    }
  };
}
