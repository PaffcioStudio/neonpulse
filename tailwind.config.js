/** @type {import('tailwindcss').Config} */

// Szarości zinc-* i kolory accent-* pochodzą ze zmiennych CSS motywu
// (src/index.css). Dzięki temu motyw zmienia całe UI: tła, ramki, teksty
// drugorzędne i wszystkie elementy z akcentem, także z modyfikatorem
// przezroczystości (np. bg-zinc-950/75, border-accent/40).
const neutral = step => `rgb(var(--n-${step}) / <alpha-value>)`;
// Tekst ma osobne zmienne --t-*: domyślnie równe --n-* (tekst w odcieniu motywu),
// a przy opcji „Neutralny tekst” czyste szarości (src/index.css).
const textNeutral = step => `rgb(var(--t-${step}) / <alpha-value>)`;
const STEPS = [50, 100, 200, 300, 400, 500, 600, 700, 800, 900, 950];

module.exports = {
  content: [
    './index.html',
    './src/**/*.{js,jsx,ts,tsx}',
  ],
  theme: {
    extend: {
      textColor: {
        zinc: Object.fromEntries(STEPS.map(s => [s, textNeutral(s)])),
      },
      colors: {
        zinc: Object.fromEntries(STEPS.map(s => [s, neutral(s)])),
        accent: {
          DEFAULT: 'rgb(var(--accent-rgb) / <alpha-value>)',
          2: 'rgb(var(--accent2-rgb) / <alpha-value>)',
          3: 'rgb(var(--accent3-rgb) / <alpha-value>)',
        },
      },
    },
  },
  plugins: [],
};
