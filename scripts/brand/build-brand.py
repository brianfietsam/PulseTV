#!/usr/bin/env python3
"""Builds every PulseTV logo file from one definition of the mark.

    pip install fonttools uharfbuzz pillow
    python3 scripts/brand/build-brand.py            # writes SVGs, then rasterizes them

Writes assets/brand/*.svg (the source logos), then runs scripts/brand/rasterize.js
(Chromium via Playwright) for the PNGs and builds the Windows .ico with Pillow.

The mark is a flat hairline TV on the wall showing a program guide: teal tiles are what is on
now, grey tiles are later. Below about 48 px the hairline frame and the 3-row guide blur, so
small sizes (favicons, tray, small Windows icon frames) use a heavier 2-row cut of the same mark.

The wordmark is Inter (SIL Open Font License) converted to outlines, so the SVGs need no font:
"Pulse" in ExtraLight, "TV" in SemiBold, the same light/heavy pairing as the app header.
"""
import os
import subprocess
import sys

import uharfbuzz as hb
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
from fontTools.ttLib import TTFont

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
OUT = os.path.join(ROOT, 'assets', 'brand')
INTER = os.environ.get('INTER_DIR', '/usr/share/fonts/opentype/inter')

TEAL = '#0a8aa3'
NIGHT = {'ink': '#ececec', 'later': '#3a3a3a', 'now': TEAL, 'tv': TEAL}
DAY = {'ink': '#111111', 'later': '#c4c4c4', 'now': '#08758b', 'tv': '#08758b'}
GROUND = '#000000'

# ---- the mark, in its own units: a 107 x 63 box (frame outer edge) ----
MARK_W, MARK_H = 107.0, 63.0
GUIDE_FULL = [[(4, 'now'), (3, 'later')], [(5, 'now'), (2, 'later')], [(2, 'now'), (3, 'later'), (2, 'later')]]
GUIDE_SMALL = [[(3, 'now'), (2, 'later')], [(2, 'now'), (3, 'later')]]


def f(n):
    return ('%.2f' % n).rstrip('0').rstrip('.')


def guide(x, y, w, h, rows, gap, colors, mono=None):
    out = []
    rh = (h - gap * (len(rows) - 1)) / len(rows)
    for ri, row in enumerate(rows):
        total = sum(a for a, _ in row)
        avail = w - gap * (len(row) - 1)
        cx, cy = x, y + ri * (rh + gap)
        for a, kind in row:
            tw = avail * a / total
            if mono is None:
                out.append(f'<rect x="{f(cx)}" y="{f(cy)}" width="{f(tw)}" height="{f(rh)}" fill="{colors[kind]}"/>')
            elif kind == 'now':   # one colour: "now" tiles solid, later ones dropped
                out.append(f'<rect x="{f(cx)}" y="{f(cy)}" width="{f(tw)}" height="{f(rh)}" fill="{mono}"/>')
            cx += tw + gap
    return ''.join(out)


def mark(colors, small=False, mono=None):
    """The mark's SVG elements, drawn in a MARK_W x MARK_H box at the origin."""
    ink = mono or colors['ink']
    if small:
        sw, gap, pad, rows = 9.0, 7.0, 7.0, GUIDE_SMALL
    else:
        sw, gap, pad, rows = 3.0, 2.0, 5.5, GUIDE_FULL
    frame = (f'<rect x="{f(sw / 2)}" y="{f(sw / 2)}" width="{f(MARK_W - sw)}" height="{f(MARK_H - sw)}" rx="{f(max(2, sw / 2))}" '
             f'fill="none" stroke="{ink}" stroke-width="{f(sw)}"/>')
    inset = sw + pad
    return frame + guide(inset, inset, MARK_W - 2 * inset, MARK_H - 2 * inset, rows, gap, colors, mono)


def place(elements, x, y, scale):
    return f'<g transform="translate({f(x)} {f(y)}) scale({f(scale)})">{elements}</g>'


# ---- wordmark: shaped with HarfBuzz (kerning), outlined with fontTools ----
class Face:
    def __init__(self, file):
        path = os.path.join(INTER, file)
        if not os.path.exists(path):
            sys.exit(f'Inter not found at {path}: set INTER_DIR to a folder with Inter-ExtraLight.otf and Inter-SemiBold.otf')
        self.tt = TTFont(path)
        self.upm = self.tt['head'].unitsPerEm
        self.glyphs = self.tt.getGlyphSet()
        blob = hb.Blob.from_file_path(path)
        self.hb = hb.Font(hb.Face(blob))
        self.cap = self.tt['OS/2'].sCapHeight / self.upm

    def run(self, text, size, x, baseline, tracking):
        """Path data for text starting at x on baseline; returns (d, advance)."""
        buf = hb.Buffer()
        buf.add_str(text)
        buf.guess_segment_properties()
        hb.shape(self.hb, buf, {'kern': True, 'liga': True})
        s = size / self.upm
        order = self.tt.getGlyphOrder()
        d, pen_x = [], 0.0
        for info, pos in zip(buf.glyph_infos, buf.glyph_positions):
            pen = SVGPathPen(self.glyphs)
            self.glyphs[order[info.codepoint]].draw(TransformPen(pen, (s, 0, 0, -s, x + (pen_x + pos.x_offset) * s, baseline)))
            d.append(pen.getCommands())
            pen_x += pos.x_advance + tracking * self.upm
        return ''.join(d), (pen_x - tracking * self.upm) * s


LIGHT = Face('Inter-ExtraLight.otf')
BOLD = Face('Inter-SemiBold.otf')
TRACK = -0.01


def wordmark_width(size):
    _, a = LIGHT.run('Pulse', size, 0, 0, TRACK)
    _, b = BOLD.run('TV', size, 0, 0, TRACK)
    return a + b + TRACK * size


def wordmark(x, baseline, size, colors, mono=None):
    d1, a = LIGHT.run('Pulse', size, x, baseline, TRACK)
    d2, _ = BOLD.run('TV', size, x + a + TRACK * size, baseline, TRACK)
    return (f'<path d="{d1}" fill="{mono or colors["ink"]}"/>'
            f'<path d="{d2}" fill="{mono or colors["tv"]}"/>')


# ---- files ----
def svg(w, h, body, title, bg=None, rx=0):
    back = f'<rect width="{f(w)}" height="{f(h)}" rx="{f(rx)}" fill="{bg}"/>' if bg else ''
    return (f'<svg xmlns="http://www.w3.org/2000/svg" width="{f(w)}" height="{f(h)}" viewBox="0 0 {f(w)} {f(h)}" '
            f'role="img" aria-label="{title}"><title>{title}</title>{back}{body}</svg>\n')


def write(name, text):
    with open(os.path.join(OUT, name), 'w', encoding='utf-8') as fh:
        fh.write(text)
    print('  assets/brand/' + name)


def mark_file(colors, small=False, mono=None, width=MARK_W * 4):
    s = width / MARK_W
    return svg(width, MARK_H * s, place(mark(colors, small, mono), 0, 0, s), 'PulseTV')


def stacked(colors, mono=None, bg=None):
    """The primary logo: the mark with PulseTV under it."""
    pad, mark_w, gap, size = 48, 320, 34, 92
    word_w = wordmark_width(size)
    w = max(mark_w, word_w) + 2 * pad
    s = mark_w / MARK_W
    mark_h = MARK_H * s
    cap = BOLD.cap * size
    h = pad + mark_h + gap + cap + pad
    body = place(mark(colors, mono=mono), (w - mark_w) / 2, pad, s)
    body += wordmark((w - word_w) / 2, pad + mark_h + gap + cap, size, colors, mono)
    return svg(w, h, body, 'PulseTV', bg)


def horizontal(colors, mono=None, bg=None):
    pad, mark_h, gap, size = 32, 96, 30, 76
    s = mark_h / MARK_H
    mark_w = MARK_W * s
    word_w = wordmark_width(size)
    cap = BOLD.cap * size
    w = pad + mark_w + gap + word_w + pad
    h = mark_h + 2 * pad
    body = place(mark(colors, mono=mono), pad, pad, s)
    body += wordmark(pad + mark_w + gap, pad + (mark_h + cap) / 2, size, colors, mono)
    return svg(w, h, body, 'PulseTV', bg)


def wordmark_file(colors, mono=None):
    pad, size = 16, 96
    word_w = wordmark_width(size)
    cap = BOLD.cap * size
    return svg(word_w + 2 * pad, cap + 2 * pad, wordmark(pad, pad + cap, size, colors, mono), 'PulseTV')


def app_icon(small=False, maskable=False, rounded=False):
    """Square icon on the night ground. Maskable keeps the mark inside the 80% safe circle."""
    size = 1024
    frac = 0.56 if maskable else (0.84 if small else 0.76)
    mw = size * frac
    s = mw / MARK_W
    body = place(mark(NIGHT, small), (size - mw) / 2, (size - MARK_H * s) / 2, s)
    return svg(size, size, body, 'PulseTV', GROUND, 180 if rounded else 0)


def pixel_icon():
    """16 x 16 cut drawn on the pixel grid (also used at exactly 2x for 32 px): a 1 px frame and
    two 2 px guide rows. Vector scaling of the bigger mark smears below 24 px."""
    px = lambda x, y, w, h, c: f'<rect x="{x}" y="{y}" width="{w}" height="{h}" fill="{c}"/>'
    ink, now, later = NIGHT['ink'], NIGHT['now'], '#4a4a4a'
    body = (px(1, 3, 14, 1, ink) + px(1, 11, 14, 1, ink) + px(1, 4, 1, 7, ink) + px(14, 4, 1, 7, ink)
            + px(3, 5, 5, 2, now) + px(9, 5, 4, 2, later)
            + px(3, 8, 3, 2, now) + px(7, 8, 6, 2, later))
    return (f'<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" shape-rendering="crispEdges" '
            f'role="img" aria-label="PulseTV"><title>PulseTV</title><rect width="16" height="16" fill="{GROUND}"/>{body}</svg>\n')


def main():
    os.makedirs(OUT, exist_ok=True)
    print('SVG logos:')
    write('pulsetv-logo.svg', stacked(NIGHT))                      # primary: mark + PulseTV under it, for dark grounds
    write('pulsetv-logo-light.svg', stacked(DAY))                  # ... for light grounds
    write('pulsetv-logo-on-black.svg', stacked(NIGHT, bg=GROUND))  # with its own black ground
    write('pulsetv-logo-white.svg', stacked(NIGHT, mono='#ffffff'))
    write('pulsetv-logo-black.svg', stacked(DAY, mono='#000000'))
    write('pulsetv-horizontal.svg', horizontal(NIGHT))
    write('pulsetv-horizontal-light.svg', horizontal(DAY))
    write('pulsetv-horizontal-white.svg', horizontal(NIGHT, mono='#ffffff'))
    write('pulsetv-horizontal-black.svg', horizontal(DAY, mono='#000000'))
    write('pulsetv-wordmark.svg', wordmark_file(NIGHT))
    write('pulsetv-wordmark-light.svg', wordmark_file(DAY))
    write('pulsetv-mark.svg', mark_file(NIGHT))
    write('pulsetv-mark-light.svg', mark_file(DAY))
    write('pulsetv-mark-white.svg', mark_file(NIGHT, mono='#ffffff'))
    write('pulsetv-mark-black.svg', mark_file(DAY, mono='#000000'))
    write('pulsetv-mark-small.svg', mark_file(NIGHT, small=True))  # favicon / tray cut
    write('pulsetv-mark-small-light.svg', mark_file(DAY, small=True))
    write('pulsetv-app-icon.svg', app_icon())
    write('pulsetv-app-icon-rounded.svg', app_icon(rounded=True))
    write('pulsetv-app-icon-small.svg', app_icon(small=True))
    write('pulsetv-app-icon-maskable.svg', app_icon(maskable=True))
    write('pulsetv-icon-16.svg', pixel_icon())
    # The web app's own favicon (vector; browsers that support it pick it over the PNGs).
    with open(os.path.join(ROOT, 'public', 'icons', 'favicon.svg'), 'w', encoding='utf-8') as fh:
        fh.write(app_icon(small=True))
    print('  public/icons/favicon.svg')

    print('PNG files (Chromium):')
    r = subprocess.run(['node', os.path.join(ROOT, 'scripts', 'brand', 'rasterize.js')], cwd=ROOT)
    if r.returncode:
        sys.exit(r.returncode)

    print('Windows icon:')
    from PIL import Image
    tmp = os.path.join(OUT, 'png')
    frames = [Image.open(os.path.join(tmp, f'ico-{n}.png')).convert('RGBA') for n in (16, 24, 32, 48, 64, 128, 256)]
    frames[-1].save(os.path.join(ROOT, 'assets', 'icon.ico'), format='ICO',
                    sizes=[im.size for im in frames], append_images=frames[:-1])
    print('  assets/icon.ico')
    small = frames[:4]   # 16, 24, 32, 48: the heavier small cut
    small[-1].save(os.path.join(ROOT, 'public', 'favicon.ico'), format='ICO',
                   sizes=[im.size for im in small], append_images=small[:-1])
    print('  public/favicon.ico')
    for n in (16, 24, 32, 48, 64, 128, 256):
        os.remove(os.path.join(tmp, f'ico-{n}.png'))


if __name__ == '__main__':
    main()
