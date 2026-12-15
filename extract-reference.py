"""Extract reusable character masks from the supplied 1672×941 handwriting sample."""

import argparse
import base64
import io
import json

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont


# Each crop contains one uninterrupted run of text, excluding the drawn branches.
RUNS = [
    ('第八章', 23, 397, 140, 486),
    ('边际革命中的英国', 151, 397, 445, 490),
    ('兴起', 504, 196, 603, 259),
    ('1871', 717, 87, 799, 143),
    ('1874', 852, 85, 939, 143),
    ('杰文斯', 986, 69, 1132, 151),
    ('门格尔', 1140, 78, 1280, 148),
    ('瓦尔拉斯', 1309, 71, 1503, 154),
    ('古典价值论受质疑', 710, 160, 1091, 224),
    ('水钻悖论', 1127, 153, 1329, 222),
    ('主观效用', 709, 231, 900, 293),
    ('边际分析', 942, 228, 1141, 291),
    ('理性选择', 1181, 224, 1370, 297),
    ('研究重心转向个体选择与资源配置', 700, 297, 1450, 366),
    ('政治经济学理论', 900, 391, 1225, 462),
    ('杰文斯', 519, 463, 658, 552),
    ('最后效用程度', 742, 463, 1035, 545),
    ('最后一单位带来的额外满足', 1067, 467, 1600, 545),
    ('继续劳动的额外痛苦', 747, 551, 1170, 623),
    ('新增产品的效用时停止', 1213, 548, 1636, 620),
    ('威克斯蒂德', 469, 676, 706, 776),
    ('边际生产力分配论', 788, 656, 1162, 727),
    ('生产要素按边际贡献取得报酬', 794, 747, 1398, 838),
]

FIXED_SPLITS = {'瓦尔拉斯': [0, 46, 92, 139, 194]}


def split_run(mask, count):
    """Prefer low-ink separators near the expected character advances."""
    width = mask.shape[1]
    step = width / count
    projection = (mask > 70).sum(axis=0)
    projection = np.convolve(projection, [0.18, 0.64, 0.18], mode='same')
    paths = {0: (0, [0])}
    for index in range(1, count):
        center = index * step
        span = min(step * .72, 27)
        options = range(max(1, round(center - span)), min(width, round(center + span + 1)))
        next_paths = {}
        for boundary in options:
            candidates = [
                (cost + 6 * ((boundary - start) / step - 1) ** 2, cuts)
                for start, (cost, cuts) in paths.items()
                if step * .45 < boundary - start < step * 1.65
            ]
            if candidates:
                cost, cuts = min(candidates, key=lambda entry: entry[0])
                next_paths[boundary] = (
                    cost + projection[boundary] + .7 * ((boundary - center) / step) ** 2,
                    cuts + [boundary],
                )
        paths = next_paths
    _, cuts = min(paths.values(), key=lambda entry: entry[0] + 6 * ((width - entry[1][-1]) / step - 1) ** 2)
    return cuts + [width]


def collect_glyphs(image):
    grayscale = image.convert('L')
    gray = np.asarray(grayscale, dtype=np.float32)
    backdrop = np.asarray(grayscale.filter(ImageFilter.GaussianBlur(6)), dtype=np.float32)
    alpha = np.clip(np.minimum((backdrop - gray - 14) * 5.5, (149 - gray) * 7), 0, 255).astype(np.uint8)
    bank = {}
    for text, left, top, right, bottom in RUNS:
        patch = alpha[top:bottom, left:right]
        cuts = FIXED_SPLITS.get(text) or split_run(patch, len(text))
        for char, start, end in zip(text, cuts, cuts[1:]):
            segment = patch[:, start:end]
            ys, xs = np.nonzero(segment > 58)
            if len(xs) < 28 or xs.max() - xs.min() < 5 or ys.max() - ys.min() < 12:
                continue
            mask = segment[max(0, ys.min()-1):ys.max()+2, max(0, xs.min()-1):xs.max()+2]
            # Favor cuts in the spaces between letters when several forms exist.
            spill = np.count_nonzero(segment[:, :2] > 105) + np.count_nonzero(segment[:, -2:] > 105)
            density = np.count_nonzero(mask > 75) / mask.size
            score = spill + 30 * max(0, .055 - density, density - .42)
            bank.setdefault(char, []).append((score, Image.fromarray(mask)))
    return {char: [image for _, image in sorted(forms, key=lambda item: item[0])[:3]] for char, forms in bank.items()}


def write_bank(bank, output):
    tile = 96
    indexed = [(char, shape) for char, forms in bank.items() for shape in forms]
    atlas = Image.new('RGBA', (tile * 10, tile * ((len(indexed) + 9) // 10)), (30, 27, 23, 0))
    bounds = {}
    for index, (char, mask) in enumerate(indexed):
        mask.thumbnail((tile - 4, tile - 4), Image.Resampling.LANCZOS)
        x, y = (index % 10) * tile, (index // 10) * tile
        ink = Image.new('RGBA', mask.size, (26, 24, 21, 0))
        ink.putalpha(mask)
        atlas.paste(ink, (x, y))
        bounds.setdefault(char, []).append([x, y, *mask.size])
    png = io.BytesIO()
    atlas.save(png, 'PNG', optimize=True)
    data = dict(image='data:image/png;base64,' + base64.b64encode(png.getvalue()).decode('ascii'), glyphs=bounds)
    output.write('const sampleInk = ' + json.dumps(data, ensure_ascii=False, separators=(',', ':')) + ';\n')


def write_contact_sheet(bank, path):
    glyphs = list(bank.items())
    sheet = Image.new('RGB', (900, ((len(glyphs) + 14) // 15) * 76), '#fff')
    draw = ImageDraw.Draw(sheet)
    label = ImageFont.truetype('C:/Windows/Fonts/msyh.ttc', 15)
    for index, (char, forms) in enumerate(glyphs):
        x, y = (index % 15) * 60, (index // 15) * 76
        mask = forms[0].copy()
        mask.thumbnail((47, 49), Image.Resampling.LANCZOS)
        sheet.paste('#161514', (x + (60 - mask.width) // 2, y + 3), mask)
        draw.text((x + 23, y + 54), char, font=label, fill='#666')
    sheet.save(path)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('image')
    parser.add_argument('output', type=argparse.FileType('w', encoding='utf-8'))
    parser.add_argument('--preview')
    args = parser.parse_args()
    bank = collect_glyphs(Image.open(args.image))
    write_bank(bank, args.output)
    if args.preview:
        write_contact_sheet(bank, args.preview)
    print(f'{len(bank)} characters, {sum(map(len, bank.values()))} forms')
