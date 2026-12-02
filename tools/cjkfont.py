#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
# Copyright (c) 2026 The RadioFoundry Authors
"""Build the firmware's CJK glyph table from an outline font that permits it.

The radio draws one byte a character from its fixed-cell Latin fonts (core/ui/font.h). A CJK catalog needs a second
face: a square bitmap per ideograph, looked up by code point, with its own advance width. This tool rasterizes
the characters a catalog uses into a 16x16 cell - the height of the 8x16 Latin font, so CJK and Latin share a line -
and writes the C tables the firmware links (core/ui/cjk_font_data.c) plus a PNG preview.

    tools/cjkfont.py --font NotoSansSC[wght].ttf --weight 500 \
        --font-name "Noto Sans SC 2.004" \
        --copyright "2014-2021 Adobe (http://www.adobe.com/), with Reserved Font Name 'Source'" \
        --license LICENSES/OFL-1.1.txt --spdx OFL-1.1 \
        --po core/ui/lang/zh.po --chars-file tools/cjk_names_zh.txt \
        --out-c core/ui/cjk_font_data.c --out-png /tmp/cjk.png
    tools/cjkfont.py ... --text "确认 取消 信道" --out-c /tmp/cjk.c

--chars-file adds characters from a UTF-8 file (one name per line, # comments ignored) to the catalog's characters.
It is for user text the catalogs do not contain, such as Chinese channel names.
The cell is 16x16 pixels because smaller is not readable: at 12x12 an outline font loses the strokes of all but the
simplest characters (a hand-tuned 12x12 bitmap font would do it, but none with a license that suits this project).

A glyph is drawn at the left baseline of the font's em square, and that square - not the glyph's own ink - is what
becomes the cell. Every character of a CJK font is laid out in the em square, so this keeps a punctuation mark (, .
and 、) at the bottom left where the font puts it, and leaves an outline that reaches the edge of the square intact.

What it writes is data derived from the font, so the font's license must allow embedding bitmaps; an SIL Open Font
License font (Noto Sans SC, Source Han Sans) does, and its notice and full license text go at the top of the generated
file. Do not run this on a vendor font that forbids it.

The generated header carries the font file's SHA-256 and the version in --font-name, so a new string with a new
character is regenerated from the same font and not from memory (docs/dev/translating.md, "The CJK glyph table").
"""
import argparse
import hashlib
import heapq
import os
import re
import sys
from collections import Counter

# Pillow is only needed to render glyphs (main), not to read the tables the checks inspect. Import it where it is
# used so this module imports without Pillow installed: CI's checks job and the rfoundry OS jobs don't install it.
CELL = 16				# pixels square; the height of the 8x16 Latin font
MENU_CELL = 18
STRIP_CELL = 13

# A full-width ideograph: a CJK font's layout box for it is its em square, which is the cell every glyph is drawn in
EM_REF = "\u56fd"			# 国


# A variable font needs its weight picked: the default instance is too thin at 12-16 px, where a stroke is one pixel
def load_font(path, size, weight, index):
    from PIL import ImageFont
    f = ImageFont.truetype(path, size, index=index)
    if weight:
        try:
            f.set_variation_by_axes([weight])
        except (OSError, ValueError):
            print("cjkfont: %s has no weight axis; using its default" % path, file=sys.stderr)
    return f


# The glyph bytes of font.h: the Latin fonts draw them (one byte each), so the CJK face does not need them
MACRO_CHARS = "\u2026\u00b7\u2192\u00b0\u2912\u2913"


# From a catalog: every character a msgstr holds that is not ASCII, which is what the Latin fonts cannot draw
def chars_from_po(path, context=None):
    with open(path, encoding="utf-8") as f:
        text = f.read()
    out = set()
    pattern = r'^msgstr "((?:[^"\\]|\\.)*)"$'
    if context:
        pattern = rf'^msgctxt "{context}"\nmsgid "[^"\n]*"\n' + pattern
    for m in re.finditer(pattern, text, re.M):
        s = m.group(1).replace('\\"', '"').replace("\\n", "\n").replace("\\\\", "\\")
        out.update(ch for ch in s if ord(ch) > 0x7E and ch not in MACRO_CHARS)
    return out


# From a reviewed name list: every character outside ASCII and the Latin font's macro characters. Lines starting with
# # are comments, so a list can explain where its names came from.
def chars_from_file(path):
    out = set()
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith("#"):
                continue
            out.update(ch for ch in line if ord(ch) > 0x7E and ch not in MACRO_CHARS)
    return out


def gb2312_level1():
    """The 3755 common ideographs (GB2312 level 1, rows 16-55): what a user's Chinese channel names are drawn from."""
    chars = set()
    for hb in range(0xB0, 0xD8):
        for lb in range(0xA1, 0xFF):
            if hb == 0xD7 and lb > 0xF9:
                break
            try:
                chars.add(bytes([hb, lb]).decode("gb2312"))
            except UnicodeDecodeError:
                pass
    return chars


def codepoint_ok(cp):
    # The BMP only: a catalog's UTF-8 never carries a surrogate, and every CJK block is below U+10000
    return 0 < cp <= 0xFFFF and not 0xD800 <= cp <= 0xDFFF


def em_box(font, size):
    """The em square on the drawing canvas in pixels, relative to the left baseline every glyph is drawn at."""
    x0, y0, x1, y1 = font.getbbox(EM_REF, anchor="ls")
    side = max(x1 - x0, y1 - y0, size)
    cx, cy = (x0 + x1) / 2.0, (y0 + y1) / 2.0
    left, top = round(cx - side / 2.0), round(cy - side / 2.0)
    return left, top, left + side, top + side


def rasterize(font, ch, window, size=CELL):
    """Draw a glyph on the em square and return its pixel coverage."""
    from PIL import Image, ImageDraw
    x0, y0, x1, y1 = window
    side = x1 - x0
    pad = side				# room around the square for an outline that reaches past it
    im = Image.new("L", (2 * pad + side, 2 * pad + side), 0)
    ImageDraw.Draw(im).text((pad, pad), ch, font=font, fill=255, anchor="ls")
    ink = im.crop((pad + x0, pad + y0, pad + x1, pad + y1))
    return ink.resize((size, size), Image.LANCZOS)


def to_rows(cell, bpp, threshold):
    if bpp == 1:
        cell = cell.point(lambda v: int(v >= threshold))
    else:
        cell = cell.point(lambda v: (v + 42) // 85)
    per_byte = 8 // bpp
    width, height = cell.size
    rows = []
    for y in range(height):
        row = bytearray((width + per_byte - 1) // per_byte)
        for x in range(width):
            row[x // per_byte] |= cell.getpixel((x, y)) << (8 - bpp * (x % per_byte + 1))
        rows.append(bytes(row))
    return rows


def c_bytes(ch):
    """The character's UTF-8 bytes, as the comment that marks its glyph in the generated table."""
    return "".join("\\x%02X" % b for b in ch.encode("utf-8"))


def write_bitmaps(out, glyphs, bpp, threshold):
    out.write("const uint8_t cjk_font_bpp = %d;\n" % bpp)
    out.write("const uint8_t cjk_font_bits[] = {\n")
    for cp, ch, cell in glyphs:
        out.write("\t/* U+%04X \"%s\" */\n" % (cp, c_bytes(ch)))
        for row in to_rows(cell, bpp, threshold):
            out.write("\t" + ", ".join("0x%02X" % b for b in row) + ",\n")
    out.write("};\n")


def write_strip_face(out, font, chars):
    from PIL import Image, ImageDraw

    # These are uppercase-style status labels. Size the ink itself to the signal bar instead of using the em box.
    glyphs = []
    for ch in sorted(chars):
        x0, y0, x1, y1 = font.getbbox(ch, anchor="ls")
        im = Image.new("L", (x1 - x0, y1 - y0), 0)
        ImageDraw.Draw(im).text((-x0, -y0), ch, font=font, fill=255, anchor="ls")
        ink = im.getbbox()
        if ink:
            cell = im.crop(ink).resize((STRIP_CELL, STRIP_CELL), Image.Resampling.BOX)
            glyphs.append((ord(ch), to_rows(cell, 1, 105)))

    out.write("// Native 13 px, one-bit glyphs for the wide status strip.\n")
    out.write("const uint16_t cjk_strip_cp[] = { " + "".join(f"0x{cp:04X}, " for cp, _ in glyphs) + "0 };\n")
    out.write("const uint8_t cjk_strip_bits[] = {\n")
    for _, rows in glyphs:
        out.write("\t" + ", ".join(f"0x{b:02X}" for row in rows for b in row) + ",\n")
    if not glyphs:
        out.write("\t0,\n")
    out.write("};\n")


def byte_codes(values, nodes):
    # A short per-column Huffman tree covers the common bytes. Rare bytes share an escape leaf (256).
    counts = Counter(values)
    common = counts.most_common(32)
    if 257 in counts and 257 not in dict(common):
        common.append((257, counts[257]))
    queue = [(count, value, value) for value, count in common]
    other = sum(counts.values()) - sum(count for _, count in common)
    if other:
        queue.append((other, 256, 256))
    heapq.heapify(queue)
    while len(queue) > 1:
        n, a, left = heapq.heappop(queue)
        m, b, right = heapq.heappop(queue)
        heapq.heappush(queue, (n + m, min(a, b), (left, right)))

    codes = {}

    def index(node, code, bits):
        if isinstance(node, int):
            codes[node] = (code, bits)
            return node
        left, right = node
        children = (index(left, code << 1, bits + 1), index(right, (code << 1) | 1, bits + 1))
        nodes.append(children)
        return 257 + len(nodes)

    return index(queue[0][2], 0, 0), codes


def pack_face(glyphs, threshold):
    rows = [to_rows(cell, 2, threshold) for _, _, cell in glyphs]
    stride = len(rows[0][0])
    # Repeated vertical patterns are common in ideographs. The decoder already has the preceding row.
    rows = [[[257 if y and byte == glyph[y - 1][x] else byte for x, byte in enumerate(row)]
             for y, row in enumerate(glyph)] for glyph in rows]
    nodes, roots, codes = [], [], []
    for column in range(stride):
        root, code = byte_codes((row[column] for glyph in rows for row in glyph), nodes)
        roots.append(root)
        codes.append(code)
    offsets, data = [], bytearray()
    for glyph in rows:
        offsets.append(len(data))
        stream = bits = 0
        for row in glyph:
            for code, value in zip(codes, row):
                if value in code:
                    word, width = code[value]
                else:
                    escape, n = code[256]
                    word, width = (escape << 8) | value, n + 8
                stream = (stream << width) | word
                bits += width
        padding = -bits % 8
        data.extend((stream << padding).to_bytes((bits + padding) // 8, "big"))
    if offsets[-1] > 0xFFFF:
        raise ValueError("packed CJK glyph offsets exceed 16 bits")
    return nodes, roots, offsets, data


def write_packed_face(out, name, glyphs, threshold):
    nodes, roots, offsets, data = pack_face(glyphs, threshold)
    for suffix, typ, values, columns in (
        ("tree[][2]", "uint16_t", [f"{{ {a}, {b} }}" for a, b in nodes], 5),
        ("roots[]", "uint16_t", [str(v) for v in roots], 8),
        ("offsets[]", "uint16_t", [str(v) for v in offsets], 10),
        ("bits[]", "uint8_t", [f"0x{v:02X}" for v in data], 16),
    ):
        out.write(f"const {typ} {name}_{suffix} = {{\n")
        for i in range(0, len(values), columns):
            out.write("\t" + ", ".join(values[i:i + columns]) + ",\n")
        out.write("};\n\n")


def write_preview(glyphs, path, bpp, zoom=3, gap=3):
    from PIL import Image, ImageDraw
    cols = 16
    step = CELL * zoom + gap
    nrows = (len(glyphs) + cols - 1) // cols
    per_byte = 8 // bpp
    mask = (1 << bpp) - 1
    sheet = Image.new("L", (cols * step + gap, nrows * step + gap), 0)
    d = ImageDraw.Draw(sheet)
    for i, rows in enumerate(glyphs):
        x0 = gap + (i % cols) * step
        y0 = gap + (i // cols) * step
        for y, row in enumerate(rows):
            for x in range(CELL):
                coverage = (row[x // per_byte] >> (8 - bpp * (x % per_byte + 1))) & mask
                if coverage:
                    d.rectangle([x0 + x * zoom, y0 + y * zoom, x0 + x * zoom + zoom - 1,
                                 y0 + y * zoom + zoom - 1], fill=255 * coverage // mask)
    sheet.save(path)


def license_lines(path):
    """The font's license text, without a copyright line of its own: --copyright names the holder of this data."""
    with open(path, encoding="utf-8") as f:
        lines = f.read().strip().splitlines()
    while lines and (lines[0].startswith("Copyright") or not lines[0].strip()):
        lines.pop(0)
    return lines


def main():
    ap = argparse.ArgumentParser(description="Build the firmware's CJK glyph table (docs/dev/translating.md)")
    ap.add_argument("--font", required=True, help="an outline font whose license allows embedding bitmaps")
    ap.add_argument("--font-index", type=int, default=0, help="a face inside a .ttc (default 0)")
    ap.add_argument("--weight", type=int, default=500, help="the variable font's weight axis (0: its default)")
    ap.add_argument("--supersample", type=int, default=2, help="render this much larger, then shrink (default 2)")
    ap.add_argument("--threshold", type=int, default=100, help="1-bit coverage that counts as ink, 0-255 (default 100)")
    ap.add_argument("--bpp", choices=(1, 2), type=int, default=1,
                    help="bits per pixel; 2 also emits a compact table for builds without font antialiasing")
    ap.add_argument("--menu-face", action="store_true", help="also emit packed 16 and 18 px faces for Chinese menus")
    ap.add_argument("--po", help="take the characters from a gettext catalog's msgstr lines")
    ap.add_argument("--text", help="take the characters from this text instead")
    ap.add_argument("--chars-file", help="also take the characters from a UTF-8 name list (# comments ignored)")
    ap.add_argument("--gb2312-level1", action="store_true",
                    help="also the 3755 common ideographs (GB2312 level 1), so Chinese channel names draw")
    ap.add_argument("--font-name", default="", help="the font and its version, for the generated file's notice")
    ap.add_argument("--copyright", required=True, help="the font's copyright line (SPDX-FileCopyrightText)")
    ap.add_argument("--license", required=True, help="the font's license text, carried in the generated file")
    ap.add_argument("--spdx", required=True, help="the font data's SPDX license identifier (e.g. OFL-1.1)")
    ap.add_argument("--out-c", required=True, help="the C file to write")
    ap.add_argument("--out-png", help="a preview image to write")
    args = ap.parse_args()

    if not args.po and not args.text:
        ap.error("give --po or --text")
    if args.menu_face and args.bpp != 2:
        ap.error("--menu-face needs --bpp 2")
    chars = chars_from_po(args.po) if args.po else set(args.text)
    if args.chars_file:
        chars |= chars_from_file(args.chars_file)
    if args.gb2312_level1:
        chars |= gb2312_level1()
    chars = sorted(ch for ch in chars if codepoint_ok(ord(ch)) and not ch.isspace())
    if not chars:
        ap.error("no characters to build")

    font = load_font(args.font, CELL * args.supersample, args.weight, args.font_index)
    window = em_box(font, CELL * args.supersample)
    glyphs, missing = [], []
    for ch in chars:
        cell = rasterize(font, ch, window)
        rows = to_rows(cell, args.bpp, args.threshold)
        if not any(any(row) for row in rows):
            missing.append(ch)
            continue
        glyphs.append((ord(ch), ch, cell))
    if missing:
        print("cjkfont: %d character(s) the font does not draw: %s" % (len(missing), "".join(missing)), file=sys.stderr)
    if not glyphs:
        ap.error("every character came out blank")

    if args.out_png:
        write_preview([to_rows(cell, args.bpp, args.threshold) for _, _, cell in glyphs], args.out_png, args.bpp)
    if args.menu_face:
        size = MENU_CELL * args.supersample
        menu_font = load_font(args.font, size, args.weight, args.font_index)
        menu_window = em_box(menu_font, size)
        menu_glyphs = [(cp, ch, rasterize(menu_font, ch, menu_window, MENU_CELL)) for cp, ch, _ in glyphs]
    strip_chars = chars_from_po(args.po, r"TOP_CHIP_(?:DUAL|SCAN|ROAM)") if args.po else set()
    # A heavier outline keeps thin strokes connected after quantization to one bit at 13 px.
    strip_weight = max(args.weight, 520)
    strip_font = load_font(args.font, STRIP_CELL * 8, strip_weight, args.font_index) if strip_chars else None

    name = args.font_name or os.path.basename(args.font)
    with open(args.font, "rb") as f:
        sha = hashlib.sha256(f.read()).hexdigest()
    license_text = license_lines(args.license)
    glyph_bytes = CELL * CELL * args.bpp // 8

    with open(args.out_c, "w", encoding="utf-8", newline="\n") as f:
        # REUSE-IgnoreStart: a header written into the generated file, not this file's
        f.write("// SPDX-License-Identifier: %s\n" % args.spdx)
        # REUSE-IgnoreEnd
        f.write("// SPDX-FileCopyrightText: %s\n" % args.copyright)
        f.write("//\n")
        f.write("// Generated by tools/cjkfont.py from %s; do not edit.\n" % name)
        f.write("// The font file's SHA-256: %s\n" % sha)
        f.write("//\n")
        f.write("// The font's license covers this data: it is a bitmap of its glyphs, not part of RadioFoundry's\n")
        f.write("// MIT-licensed code. Regenerate it, never hand-edit it (docs/dev/translating.md).\n")
        f.write("// %d glyphs of %dx%d pixels, sorted by code point (core/ui/cjk_font.h)\n"
                % (len(glyphs), CELL, CELL))
        f.write("//\n// License of the font data:\n//\n")
        f.write("//   Copyright %s\n" % args.copyright)
        for line in license_text:
            f.write(("//   %s" % line).rstrip() + "\n")
        f.write("\n")
        f.write('#include "cjk_font.h"\n\n')
        f.write("#if CONFIG_LANG_ZH\n")
        f.write("const uint16_t cjk_font_cp[] = {\n")
        for i, (cp, _, _) in enumerate(glyphs):
            f.write("\t0x%04X,%s" % (cp, "\n" if i % 8 == 7 or i == len(glyphs) - 1 else " "))
        f.write("};\n\n")
        if args.menu_face:
            f.write("#if CONFIG_CJK_MENU_FONT\n")
            write_packed_face(f, "cjk_packed", glyphs, args.threshold)
            write_packed_face(f, "cjk_menu", menu_glyphs, args.threshold)
        if args.bpp == 2:
            f.write("#elif CONFIG_FONT_AA\n" if args.menu_face else "#if CONFIG_FONT_AA\n")
            write_bitmaps(f, glyphs, 2, args.threshold)
            f.write("#else\n")
        write_bitmaps(f, glyphs, 1, args.threshold)
        if args.bpp == 2:
            f.write("#endif\n")
        f.write("\n")
        f.write("const uint16_t cjk_font_count = %d;\n\n" % len(glyphs))
        write_strip_face(f, strip_font, strip_chars)
        f.write("#endif\n")

    print("cjkfont: %d glyphs of %dx%d, %d bytes of bitmap, %d bytes of code points"
          % (len(glyphs), CELL, CELL, len(glyphs) * glyph_bytes, len(glyphs) * 2))


if __name__ == "__main__":
    main()
