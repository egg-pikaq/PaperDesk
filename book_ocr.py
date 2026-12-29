import sys
from pathlib import Path
import json
sys.path.insert(0, str(Path(__file__).parent / "Runtime" / "ocr"))
import pymupdf
from rapidocr_onnxruntime import RapidOCR

def extract(filename, numbers, layout=False):
    reader = RapidOCR(intra_op_num_threads=2, inter_op_num_threads=1)
    pages = {}
    with pymupdf.open(filename) as doc:
        for number in numbers:
            page = doc[number - 1]
            scale = min(3, 1800 / max(page.rect.width, page.rect.height))
            pixels = page.get_pixmap(matrix=pymupdf.Matrix(scale, scale))
            lines, _ = reader(pixels.tobytes("png"))
            if not layout:
                pages[number] = "\n".join(line[1] for line in lines or [])
                continue
            rows = []
            for points, text, _ in lines or []:
                xs, ys = zip(*points)
                left = max(0, min(xs)) / pixels.width
                top = max(0, min(ys)) / pixels.height
                width = min(1, max(xs) / pixels.width) - left
                height = min(1, max(ys) / pixels.height) - top
                if text.strip() and width > 0 and height > 0:
                    rows.append([left, top, width, height, text])
            pages[number] = rows
    return pages

if __name__ == "__main__":
    layout = sys.argv[2] == "--layout"
    numbers = sys.argv[3:] if layout else sys.argv[2:]
    print(json.dumps(extract(sys.argv[1], list(map(int, numbers)), layout)))
