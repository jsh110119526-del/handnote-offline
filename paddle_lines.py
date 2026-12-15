"""Detect horizontal handwritten rows and map conservative glyph boxes to the input photo."""

from dataclasses import dataclass
import math
import unicodedata

import cv2
import numpy as np


MAX_LINES = 36


def _groups(active, gap):
    points = np.flatnonzero(active)
    for run in np.split(points, np.flatnonzero(np.diff(points) > gap + 1) + 1):
        if len(run):
            yield int(run[0]), int(run[-1]) + 1


def _ink(rgb):
    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
    smoothed = cv2.GaussianBlur(gray, (0, 0), max(2, min(gray.shape) / 80))
    mask = ((smoothed.astype(np.int16) - gray >= 16) & (gray < 227)).astype(np.uint8)
    _, components, stats, _ = cv2.connectedComponentsWithStats(mask, connectivity=8)
    size = min(gray.shape)
    large_component = max(14, min(54, size * .24), size * .13)
    keep = ((stats[:, cv2.CC_STAT_AREA] >= max(3, round((size / 415) ** 2)))
            & (stats[:, cv2.CC_STAT_WIDTH] <= large_component)
            & (stats[:, cv2.CC_STAT_HEIGHT] <= large_component))
    keep[0] = False
    heights = stats[keep, cv2.CC_STAT_HEIGHT]
    # Disconnected radicals and thin strokes are smaller than the complete glyph.
    char_height = max(8, min(size * .16, float(np.percentile(heights, 75)) * 1.45)) if len(heights) else 8
    return keep[components].astype(np.uint8), char_height


def _slope_profile(mask):
    """Estimate up to three local baselines, correcting perspective only when rows sharpen."""
    height, width = mask.shape
    factor = min(1, 580 / max(height, width))
    reduced = cv2.resize(mask, (max(1, round(width * factor)), max(1, round(height * factor))),
                         interpolation=cv2.INTER_AREA)
    h, w = reduced.shape
    zone_heights = (.17, .50, .83)
    slopes = []
    for fraction in zone_heights:
        top, bottom = max(0, round(h * (fraction - .18))), min(h, round(h * (fraction + .18)))
        rows, cols = np.nonzero(reduced[top:bottom])
        keep = (cols >= .04 * w) & (cols < .96 * w)
        rows, cols = rows[keep], cols[keep] - w / 2
        if len(rows) < max(70, w) or np.ptp(cols) < .35 * w:
            slopes.append(0.0)
            continue

        def concentration(slope):
            bins = np.rint(rows - slope * cols + w * .22).astype(np.int32)
            sums = np.bincount(bins)
            smooth = np.convolve(sums, [1, 2, 3, 2, 1], mode="same")
            return float(smooth @ smooth)

        choices = [(concentration(slope), slope) for slope in np.linspace(-.21, .21, 57)]
        score, best = max(choices, key=lambda pair: (pair[0], -abs(pair[1])))
        slopes.append(float(best) if score > 1.019 * concentration(0) and abs(best) >= .012 else 0.0)

    # Limit change in slope so the inverse mapping remains monotonic across the photo.
    max_change = min(.16, .16 * height / width)
    for index in range(1, len(slopes)):
        slopes[index] = float(np.clip(slopes[index], slopes[index - 1] - max_change, slopes[index - 1] + max_change))
    return np.interp(np.arange(height), np.asarray(zone_heights) * height, slopes).astype(np.float32)


def _row_bands(ink, char_height):
    height, width = ink.shape
    # Exclude a narrow outer edge from voting to avoid notebook and desk edges.
    margin = min(int(.035 * width), round(char_height))
    votes = ink[:, margin:width - margin].sum(axis=1)
    kernel = max(3, int(char_height * .20) | 1)
    signal = cv2.GaussianBlur(votes.astype(np.float32).reshape(-1, 1), (1, kernel), 0).ravel()
    minimum = max(2.5, char_height * .18)
    for start, stop in _groups(signal >= minimum, max(1, round(char_height * .11))):
        if stop - start < max(5, char_height * .30):
            continue
        local = signal[start:stop]
        peak_radius = max(2, round(char_height * .20))
        neighborhood = cv2.dilate(local.reshape(-1, 1), np.ones((2 * peak_radius + 1, 1), np.uint8)).ravel()
        peaks = np.flatnonzero((local >= neighborhood) & (local >= minimum * 1.7))
        anchors = []
        for peak in sorted(peaks, key=lambda pos: -local[pos]):
            if all(abs(peak - anchor) >= char_height * .83 for anchor in anchors):
                anchors.append(int(peak))
        anchors.sort()
        cuts = []
        for first, second in zip(anchors, anchors[1:]):
            search_a = first + max(1, round((second - first) * .22))
            search_b = second - max(1, round((second - first) * .22))
            if search_a >= search_b:
                continue
            valley = search_a + int(np.argmin(local[search_a:search_b + 1]))
            if local[valley] <= .72 * min(local[first], local[second]):
                cuts.append(start + valley)
        edges = [start, *cuts, stop]
        for index, (top, bottom) in enumerate(zip(edges, edges[1:])):
            upper = top if index else max(0, top - max(2, round(char_height * .09)))
            lower = bottom if index + 2 < len(edges) else min(height, bottom + max(2, round(char_height * .09)))
            yield upper, lower


def _glyph(char):
    return unicodedata.name(char, "").startswith(("CJK UNIFIED IDEOGRAPH-", "CJK COMPATIBILITY IDEOGRAPH-")) or char == chr(0x3007)


@dataclass(eq=False)
class Line:
    image: np.ndarray
    mask: np.ndarray
    left: int
    top: int
    source_shape: tuple
    slopes: np.ndarray
    char_height: float

    def _box(self, left, top, right, bottom, label=""):
        global_left, global_right = self.left + left, self.left + right
        global_top, global_bottom = self.top + top, self.top + bottom
        height, width = self.source_shape
        rows = np.arange(global_top, global_bottom, dtype=np.float32)
        shear = self.slopes[global_top:global_bottom]
        ys = rows[:, None] + shear[:, None] * (np.array([global_left, global_right]) - width / 2)
        y1, y2 = max(0, math.floor(ys.min()) - 1), min(height, math.ceil(ys.max()) + 2)
        x1, x2 = max(0, global_left), min(width, global_right)
        if x2 - x1 < 4 or y2 - y1 < 4:
            return None
        return {"x": x1, "y": y1, "w": x2 - x1, "h": y2 - y1,
                "label": label, "confidence": None, "review": True}

    def _bounds(self, left, right):
        yy, xx = np.nonzero(self.mask[:, left:right])
        if len(xx) < max(7, self.char_height * .24):
            return None
        height, width = self.mask.shape
        x1, x2 = left + int(xx.min()), left + int(xx.max()) + 1
        y1, y2 = int(yy.min()), int(yy.max()) + 1
        if not max(5, self.char_height * .28) <= y2 - y1 <= self.char_height * 1.65:
            return None
        if not max(3, self.char_height * .13) <= x2 - x1 <= self.char_height * 1.78:
            return None
        return max(0, x1 - 2), max(0, y1 - 2), min(width, x2 + 2), min(height, y2 + 2)

    def _unlabelled(self, covered):
        columns = self.mask.sum(axis=0)
        for left, right in _groups(columns >= max(1, round(self.char_height * .035)),
                                   max(1, round(self.char_height * .12))):
            bounds = self._bounds(left, right)
            if bounds is None:
                continue
            x1, _, x2, _ = bounds
            if any(x1 < limit and x2 > start for start, limit in covered):
                continue
            box = self._box(*bounds)
            if box:
                yield box

    def _align(self, text, positions):
        height, width = self.mask.shape
        centers = np.asarray(positions, dtype=float) * width
        if (not len(centers) or not np.isfinite(centers).all() or centers[0] < 0 or centers[-1] > width
                or height > self.char_height * 1.82):
            return [], []
        gaps = np.diff(centers)
        if len(gaps) and min(gaps) < max(3, self.char_height * .14):
            return [], []

        # The decoder gives an approximate horizontal location, not a crop. Find
        # separations between glyphs in the source ink before assigning any text.
        projected = self.mask.sum(axis=0).astype(float)
        density = np.pad(projected, (1, 1))
        density = (density[:-2] + 2 * density[1:-1] + density[2:]) / 4
        occupied = np.flatnonzero(projected)
        if not len(occupied):
            return [], []
        characteristic = float(np.median(gaps)) if len(gaps) else self.char_height
        characteristic = min(self.char_height * 1.15, max(self.char_height * .52, characteristic))
        edges = [0]
        reliable = [centers[0] - occupied[0] <= characteristic * .95]
        for first, second in zip(centers, centers[1:]):
            midpoint = (first + second) / 2
            radius = min((second - first) * .30, characteristic * .35)
            lo = max(edges[-1] + 2, 1, math.ceil(midpoint - radius))
            hi = min(width - 2, math.floor(midpoint + radius))
            if lo > hi:
                return [], []
            cut = min(range(lo, hi + 1), key=lambda x: (density[x] + .42 * abs(x - midpoint), abs(x - midpoint)))
            edges.append(cut)
            reliable.append(density[cut] <= max(.7, self.char_height * .035))
        edges.append(width)
        reliable.append(occupied[-1] - centers[-1] <= characteristic * .95)

        boxes, covered = [], []
        for index, (char, center, left, right) in enumerate(zip(text, centers, edges, edges[1:])):
            bounds = self._bounds(left, right)
            if bounds is None:
                continue
            if not _glyph(char):
                covered.append((left, right))
                continue
            x1, y1, x2, y2 = bounds
            aligned = (reliable[index] and reliable[index + 1]
                       and abs(center - (x1 + x2) / 2) <= characteristic * .48
                       and y2 - y1 >= self.char_height * .44
                       and x2 - x1 <= characteristic * 1.55)
            box = self._box(*bounds, label=char if aligned else "")
            if box:
                covered.append((left, right))
                boxes.append(box)
        return boxes, covered

    def proposals(self, text="", spans=None, *, centers=None):
        """Return clipped photo boxes. Missing or unreliable decoder positions yield blank labels."""
        if spans is not None:
            centers = [(left + right) / 2 if 0 <= left < right <= 1 else math.nan
                       for left, right in spans]
        if centers is not None and len(centers) == len(text):
            paired = [(char, center) for char, center in zip(text, centers) if not char.isspace()]
        else:
            paired = []
        boxes, covered = self._align(*zip(*paired)) if paired else ([], [])
        return sorted([*boxes, *self._unlabelled(covered)], key=lambda box: box["x"])


class LineSet(list):
    def __init__(self, lines, *, truncated, deskewed):
        super().__init__(lines)
        self.truncated = truncated
        self.deskewed = deskewed


def detect_lines(image, max_lines=MAX_LINES):
    """Find conservative horizontal strips in a Pillow image, in reading order."""
    rgb = np.asarray(image.convert("RGB"))
    height, width = rgb.shape[:2]
    mask, char_height = _ink(rgb)
    slopes = _slope_profile(mask)
    deskewed = bool(np.any(slopes))
    if deskewed:
        x, y = np.meshgrid(np.arange(width, dtype=np.float32), np.arange(height, dtype=np.float32))
        source_y = y + slopes[:, None] * (x - width / 2)
        rgb = cv2.remap(rgb, x, source_y, cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT,
                        borderValue=(255, 255, 255))
        mask = cv2.remap(mask, x, source_y, cv2.INTER_NEAREST)

    # Preserve the original pixels for OCR. The mask alone suppresses page rules and specks.
    rule_width = min(width, max(15, round(char_height * 3.2), round(width * .12)))
    rules = cv2.morphologyEx(mask, cv2.MORPH_OPEN, np.ones((1, rule_width), np.uint8))
    mask = mask.copy()
    mask[cv2.dilate(rules, np.ones((3, 3), np.uint8)) != 0] = 0

    chunks = []
    for top, bottom in _row_bands(mask, char_height):
        votes = mask[top:bottom].sum(axis=0)
        candidates = _groups(votes >= max(1, round(char_height * .045)),
                             max(4, round(char_height * 2.65)))
        for left, right in candidates:
            ink_area = int(votes[left:right].sum())
            if right - left < max(9, char_height * .60) or ink_area < max(18, char_height * 1.3):
                continue
            at_edge = left < width * .035 or right > width * .965
            if at_edge and right - left < char_height * 1.9:
                continue
            pad = max(3, round(char_height * .14))
            support = int(np.count_nonzero(votes[left:right]))
            chunks.append((support, max(0, left - pad), top, min(width, right + pad), bottom))

    limit = max(0, min(MAX_LINES, max_lines))
    # Keep clear, substantial rows across the whole photo when hitting the CPU cap.
    # Otherwise a noisy header can use up the budget before reaching its last rows.
    selected = sorted(sorted(chunks, key=lambda c: -c[0])[:limit], key=lambda c: (c[2], c[1]))
    lines = [Line(rgb[t:b, l:r].copy(), mask[t:b, l:r].copy(), l, t, (height, width), slopes, char_height)
             for _, l, t, r, b in selected]
    return LineSet(lines, truncated=len(chunks) > limit, deskewed=deskewed)
