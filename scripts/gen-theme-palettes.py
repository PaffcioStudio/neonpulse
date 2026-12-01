#!/usr/bin/env python3
"""Generuje zmienne CSS motywów (sekcja „CSS THEME VARIABLES” w src/index.css).

Każdy motyw dostaje akcenty, trzeci kolor dla wizualizacji i własną skalę
szarości --n-50..950: jasność z palety zinc Tailwinda, odcień i nasycenie
z motywu (ciemne stopnie, czyli tła i ramki, są zabarwione mocniej niż jasne,
czyli tekst). Wynik wklej w miejsce bloków motywów w src/index.css.

Użycie: python3 scripts/gen-theme-palettes.py
"""
import colorsys

ZINC = {50: 'fafafa', 100: 'f4f4f5', 200: 'e4e4e7', 300: 'd4d4d8', 400: 'a1a1aa', 500: '71717a',
        600: '52525b', 700: '3f3f46', 800: '27272a', 900: '18181b', 950: '09090b'}

THEMES = {
    'fuchsia': dict(hue=280, sat_dark=0.24, sat_light=0.10, frm='#d946ef', to='#6366f1', mid='#a855f7', third='#22d3ee'),
    'cyan':    dict(hue=212, sat_dark=0.30, sat_light=0.12, frm='#06b6d4', to='#3b82f6', mid='#0ea5e9', third='#a78bfa'),
    'green':   dict(hue=155, sat_dark=0.20, sat_light=0.08, frm='#22c55e', to='#10b981', mid='#16a34a', third='#facc15'),
    'orange':  dict(hue=28,  sat_dark=0.22, sat_light=0.10, frm='#f97316', to='#f59e0b', mid='#ea580c', third='#f43f5e'),
    'rose':    dict(hue=340, sat_dark=0.22, sat_light=0.10, frm='#f43f5e', to='#ec4899', mid='#e11d48', third='#fbbf24'),
    # Retro: stalowy grafit klasycznych odtwarzaczy, zielony „LCD”, analizator zielony -> żółty -> czerwony
    'retro':   dict(hue=210, sat_dark=0.10, sat_light=0.04, frm='#a3e635', to='#facc15', mid='#84cc16', third='#ef4444'),
}


def rgb(h):
    h = h.lstrip('#')
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))


def tint(hexv, hue, sat):
    r, g, b = [c / 255 for c in rgb(hexv)]
    _, l, _ = colorsys.rgb_to_hls(r, g, b)
    return tuple(round(c * 255) for c in colorsys.hls_to_rgb(hue / 360, l, sat))


def main():
    for name, t in THEMES.items():
        neutrals = []
        for step, hx in ZINC.items():
            k = min(1, max(0, (step - 300) / 600))
            r, g, b = tint(hx, t['hue'], t['sat_light'] + (t['sat_dark'] - t['sat_light']) * k)
            neutrals.append(f'--n-{step}:{r} {g} {b};')
        fr, to, th = rgb(t['frm']), rgb(t['to']), rgb(t['third'])
        acc = (f"--accent-from:{t['frm']}; --accent-to:{t['to']}; --accent-mid:{t['mid']}; --accent-3:{t['third']};"
               f" --accent-rgb:{fr[0]} {fr[1]} {fr[2]}; --accent2-rgb:{to[0]} {to[1]} {to[2]}; --accent3-rgb:{th[0]} {th[1]} {th[2]};"
               f" --accent-glow:rgba({fr[0]},{fr[1]},{fr[2]},.35); --accent-bg:rgba({fr[0]},{fr[1]},{fr[2]},.12);"
               f" --accent-border:rgba({fr[0]},{fr[1]},{fr[2]},.5);")
        sel = f':root, [data-theme="{name}"]' if name == 'fuchsia' else f'[data-theme="{name}"]'
        print(f'{sel} {{\n  {acc}\n  ' + ' '.join(neutrals) + '\n}')


if __name__ == '__main__':
    main()
