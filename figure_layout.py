"""Extract caption-aligned PDF figures and tables, keeping anchors in the translation source."""
from pathlib import Path
import json
import re
import sys

import fitz

CAPTION = re.compile(r"^\s*(?:Fig\.|Figure)\s*(\d+)[.:](?:\s|$)", re.I)



TABLE = re.compile(r"^\s*(?:Table|表)\s*([IVXLCDM]+|\d+)(?:\s*$|[.:：．])", re.I)


def detect_tables(page, lines, images):
    captions = [(i, box, m[1].upper()) for i, (box, text) in enumerate(lines)
                if (m := TABLE.match(text))]
    if not captions:
        return []
    rules = []
    for path in page.get_drawings():
        for item in path["items"]:
            if item[0] == "l":
                a, b = item[1:3]
                r = fitz.Rect(min(a.x, b.x), min(a.y, b.y), max(a.x, b.x), max(a.y, b.y))
            elif item[0] == "re":
                r = item[1]
            else:
                continue
            if r.width > 75 and r.height < 2:
                rules.append(r)
    tables = []
    for i, cap, label in captions:
        cx = (cap.x0 + cap.x1) / 2
        # A left-aligned title may sit outside the narrower, centered grid.
        def aligned(r):
            return r.x0 - 4 <= cx <= r.x1 + 4 or (
                cap.x0 < page.rect.width * .25 and
                abs(r.x0 + r.x1 - page.rect.width) < 36)

        candidates = []
        for below in (True, False):
            def gap(r):
                return r.y0 - cap.y1 if below else cap.y0 - r.y1

            near = sorted((r for r in rules if aligned(r) and gap(r) >= -1), key=gap)
            for edge in near:
                if gap(edge) > 62:
                    break
                # Stop at another caption or a paragraph between unrelated grids.
                end = edge
                for r in near:
                    if gap(r) <= gap(end) or abs(edge.x0-r.x0) > 4 or abs(edge.x1-r.x1) > 4:
                        continue
                    lo, hi = sorted((end.y0, r.y0))
                    if any(lo < b.y0 < hi and edge.x0 < (b.x0+b.x1)/2 < edge.x1
                           for _, b, _ in captions):
                        break
                    if hi-lo > 45 and sum(lo < b.y0 < hi and b.width > edge.width*.78
                                           and edge.x0-5 <= b.x0 < edge.x1
                                           for b, _ in lines) >= 3:
                        break
                    end = r
                if abs(edge.y0-end.y0) >= 14:
                    candidates.append((gap(edge), fitz.Rect(edge.x0, min(edge.y0,end.y0),
                                                           edge.x1, max(edge.y1,end.y1))))
                    break
            candidates.extend((gap(r), r) for r in images if aligned(r) and
                              -1 <= gap(r) < 55 and r.width > 95 and r.height > 22)
        if not candidates:
            continue
        rect = min(candidates, key=lambda pair: pair[0] + (55 if pair[1].y1 < cap.y0 and lines[i][1].strip().upper().endswith(label) else 0))[1]
        rect = (rect + (-2, -2, 2, 2)) & page.rect
        if any(rect.intersects(prev) for _, prev, _ in tables):
            continue
        # Keep multiline titles available for translation, with the grid below.
        last = i
        if rect.y0 > cap.y1:
            for j in range(i+1, len(lines)):
                b = lines[j][0]
                if b.y0 >= rect.y0 or b.y0 < cap.y0-2 or not aligned_caption(b, rect):
                    break
                last = j
        tables.append((last, rect, label))
    return tables


def aligned_caption(box, rect):
    return rect.x0 <= (box.x0 + box.x1)/2 <= rect.x1


def extract(file, overrides, export=None):
    result = {"figures": {}, "sources": {}}
    with fitz.open(file) as doc:
        for page in doc:
            number = page.number + 1
            lines = [
                (fitz.Rect(line["bbox"]), "".join(span["text"] for span in line["spans"]))
                for block in page.get_text("dict", flags=fitz.TEXTFLAGS_DICT & ~fitz.TEXT_PRESERVE_IMAGES)["blocks"]
                for line in block.get("lines", [])
            ]
            images = [fitz.Rect(i["bbox"]) for i in page.get_image_info()]
            graphics = images[:]
            if hasattr(page, "cluster_drawings"):
                graphics.extend(r for r in page.cluster_drawings(x_tolerance=4, y_tolerance=4)
                                if r.width >= 20 and r.height >= 18)
            tables = detect_tables(page, lines, images)
            graphics = [r for r in graphics if not any(
                grid.contains(fitz.Point((r.x0+r.x1)/2, (r.y0+r.y1)/2))
                for _, grid, _ in tables)]
            figures = []
            captions = []
            for index, (box, text) in enumerate(lines):
                match = CAPTION.match(text)
                if match:
                    captions.append((index, box, int(match[1])))
            for index, caption, label in captions:
                manual = overrides.get(str(label))
                if manual and number == manual[0]:
                    rect = fitz.Rect(manual[1:])
                else:
                    previous = max((c.y1 for _, c, _ in captions if c.y1 < caption.y0 and
                                    abs(c.x0 - caption.x0) < 45), default=0)
                    column = page.rect.width / 2
                    centered = caption.width >= column * 0.93 and caption.x0 > column * 0.65 and caption.x0 < column
                    left, right = (0, page.rect.width) if caption.width > column or centered else (
                        (0, column) if caption.x0 < column else (column, page.rect.width)
                    )
                    panels = [r for r in graphics if r.y1 <= caption.y0 + 1 and r.y0 > previous and
                              left <= r.x0 + 2 and r.x1 <= right + 2 and
                              r.width * r.height >= 80 and caption.y0 - r.y1 < 470]
                    if not panels or caption.y0 - max(r.y1 for r in panels) > 80:
                        continue
                    rect = fitz.Rect(panels[0])
                    for panel in panels[1:]:
                        rect |= panel
                    rect = fitz.Rect(rect.x0-3, rect.y0-3, rect.x1+3, caption.y0-2)
                rect &= page.rect
                if rect.is_empty:
                    continue
                figures.append((index, rect, label))
            if export and tables:
                for _, rect, label in tables:
                    try:
                        export.mkdir(parents=True, exist_ok=True)
                        target = export / f"table-{number}-{label}.png"
                        temp = target.with_suffix(".tmp.png")
                        page.get_pixmap(matrix=fitz.Matrix(3, 3), clip=rect).save(str(temp))
                        temp.replace(target)
                    except (OSError, RuntimeError):
                        pass
            after = {index: label for index, _, label in tables}
            before = {index: label for index, _, label in figures}
            parts = []
            for index, (box, text) in enumerate(lines):
                if index in before:
                    parts.append(f"\n[[FIG:{before[index]}]]\n")
                elif any(rect.contains(fitz.Point((box.x0+box.x1)/2, (box.y0+box.y1)/2))
                         for _, rect, _ in figures + tables):
                    continue
                parts.append(text)
                if index in after:
                    parts.append(f"\n[[TABLE:{after[index]}]]\n")
            figures.extend((i, r, "T" + label) for i, r, label in tables)
            if figures:
                result["figures"][number] = [
                    {"label": label, "rect": [rect.x0/page.rect.width, rect.y0/page.rect.height,
                                               rect.width/page.rect.width, rect.height/page.rect.height]}
                    for _, rect, label in figures
                ]
            result["sources"][number] = "\n".join(parts)
    return result


if __name__ == "__main__":
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    overrides = json.load(open(sys.argv[2], encoding="utf-8-sig")) if len(sys.argv) > 2 and sys.argv[2] != "-" else {}
    print(json.dumps(extract(sys.argv[1], overrides, Path(sys.argv[3]) if len(sys.argv)>3 else None), ensure_ascii=False))
