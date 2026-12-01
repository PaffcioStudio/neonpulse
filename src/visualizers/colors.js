// Pomocnicze funkcje kolorów dla wizualizacji na canvasie.
// Kolory motywu przychodzą jako napisy "r,g,b" (patrz hexToRgb w MusicPlayer).

export function parseRgb(str) {
  const parts = String(str || '').split(',').map(n => parseInt(n, 10));
  if (parts.length !== 3 || parts.some(n => !Number.isFinite(n))) return [217, 70, 239];
  return parts;
}

export function mix(a, b, t) {
  return [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t),
  ];
}

export function rgba(c, alpha) {
  return `rgba(${c[0]},${c[1]},${c[2]},${Math.max(0, Math.min(1, alpha))})`;
}

export const WHITE = [255, 255, 255];
export const BLACK = [0, 0, 0];

// Szybki atak, wolniejsze opadanie: słupki podskakują na uderzeniu
// i płynnie wracają, zamiast migotać co klatkę.
export function smoothValue(prev, target, attack = 0.6, release = 0.12) {
  return prev + (target - prev) * (target > prev ? attack : release);
}

// Średnia z zakresu binów FFT znormalizowana do 0..1.
export function bandAverage(buf, from, to) {
  const a = Math.max(0, Math.floor(from));
  const b = Math.min(buf.length, Math.max(a + 1, Math.floor(to)));
  let sum = 0;
  for (let i = a; i < b; i++) sum += buf[i];
  return sum / ((b - a) * 255);
}
