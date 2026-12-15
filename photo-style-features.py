"""Extract coarse, read-only style cues from a reviewed photo profile."""

import io
import json
import math
import re
import sqlite3
import sys
from pathlib import Path

import numpy as np
from PIL import Image

PROFILE = re.compile(r"[0-9a-f]{64}\Z")
MIN_SAMPLES = 4
MAX_SAMPLES = 48
MASK_THRESHOLD = 110
# Squared Euclidean distances near the ink boundary suffice to measure these
# small normalized glyphs. Larger radii saturate and become conservative.
OFFSETS = sorted(
    (dy*dy + dx*dx, dy, dx)
    for dy in range(-8, 9)
    for dx in range(-8, 9)
    if 0 < dy*dy + dx*dx <= 64
)


class ProfileError(Exception):
    pass


def clip(value, low, high):
    return min(high, max(low, float(value)))


def normalized_ink(blob):
    if not isinstance(blob, bytes) or not 45 <= len(blob) <= 24 * 1024:
        raise ProfileError()
    with Image.open(io.BytesIO(blob), formats=("PNG",)) as image:
        if image.size != (128, 128) or image.mode != "L":
            raise ProfileError()
        # Archival tiles are dark ink on white paper.
        return np.asarray(image, dtype=np.uint8) <= 255 - MASK_THRESHOLD


def stroke_ratio(mask, height):
    h, w = mask.shape
    padded = np.pad(mask, 8)
    distance = np.where(mask, 81, 0).astype(np.uint8)
    for squared, y, x in OFFSETS:
        paper = ~padded[8+y:8+y+h, 8+x:8+x+w]
        np.minimum(distance, squared, out=distance, where=paper)
    neighbor = np.pad(distance, 1)
    ridge = mask.copy()
    for y, x in ((-1, -1), (-1, 0), (-1, 1), (0, -1), (0, 1), (1, -1), (1, 0), (1, 1)):
        ridge &= distance >= neighbor[1+y:1+y+h, 1+x:1+x+w]
    if not ridge.any():
        return None
    # Subtract one pixel because the distance is to a paper pixel center.
    return float(np.median(2 * np.sqrt(distance[ridge].astype(float)) - 1) / height)


def vertical_tracks(mask, stroke):
    """Find isolated near-vertical runs without relying on a glyph identity."""
    height, width = mask.shape
    tracks = []
    previous = []
    for y, row in enumerate(mask):
        boundaries = np.flatnonzero(np.diff(np.pad(row, 1).astype(np.int8)))
        runs = [(int(left), int(right)) for left, right in zip(boundaries[::2], boundaries[1::2], strict=True)
                if 1 <= right - left <= max(3, stroke * 2.3)]
        prior_links = [[] for _ in previous]
        links = []
        for j, (left, right) in enumerate(runs):
            overlaps = [i for i, (a, b, _) in enumerate(previous) if left < b and a < right]
            links.append(overlaps)
            for i in overlaps:
                prior_links[i].append(j)
        active = []
        for j, (left, right) in enumerate(runs):
            overlaps = links[j]
            if len(overlaps) == 1 and len(prior_links[overlaps[0]]) == 1:
                track = previous[overlaps[0]][2]
            else:
                track = []
                tracks.append(track)
            track.append((y, (left + right - 1) / 2))
            active.append((left, right, track))
        previous = active
    slopes = []
    for track in tracks:
        if len(track) < max(15, height * .22):
            continue
        ys, xs = np.asarray(track, dtype=float).T
        ys -= ys.mean()
        xs -= xs.mean()
        slope = float(ys @ xs / (ys @ ys))
        if abs(slope) <= .3 and np.median(np.abs(xs - slope * ys)) <= 1.1:
            slopes.append(slope)
    if not slopes:
        return None
    center = float(np.median(slopes))
    return center if np.median(np.abs(np.asarray(slopes) - center)) <= .085 else None


def measure(mask):
    yy, xx = np.nonzero(mask)
    if len(xx) < 30:
        return None
    box = mask[yy.min():yy.max()+1, xx.min():xx.max()+1]
    h, w = box.shape
    if h < 32 or w < 12 or not .22 <= w/h <= 2.35 or box.mean() > .66:
        return None
    ratio = stroke_ratio(box, h)
    if ratio is None or not .013 <= ratio <= .38:
        return None
    return (ratio, w/h, vertical_tracks(box, ratio*h))


def measure_profile(database, profile_id):
    if not isinstance(profile_id, str) or not PROFILE.fullmatch(profile_id):
        raise ProfileError()
    with sqlite3.connect(Path(database).resolve().as_uri() + "?mode=ro", uri=True, timeout=2) as db:
        db.execute("PRAGMA query_only=ON")
        db.execute("BEGIN")
        row = db.execute("SELECT count FROM style WHERE id=?", (profile_id,)).fetchone()
        if row is None or type(row[0]) is not int or not MIN_SAMPLES <= row[0] <= MAX_SAMPLES:
            raise ProfileError()
        rows = db.execute("SELECT png FROM style_sample WHERE profile=? ORDER BY cp LIMIT ?",
                          (profile_id, MAX_SAMPLES+1)).fetchall()
        if len(rows) != row[0]:
            raise ProfileError()
    metrics = []
    for (png,) in rows:
        measured = measure(normalized_ink(png))
        if measured is not None:
            metrics.append(measured)
    if len(metrics) < MIN_SAMPLES:
        raise ProfileError()
    stroke, aspect = np.median([entry[:2] for entry in metrics], axis=0)
    confidence = min(1.0, len(metrics)/12)
    weight = clip(1 + .68 * (float(stroke)/.085 - 1) * confidence, .72, 1.28)
    # Breadth is partly character structure. Transfer it less strongly than weight.
    width = clip(1 + .35 * (float(aspect)/.86 - 1) * confidence, .86, 1.14)
    slopes = np.asarray([entry[2] for entry in metrics if entry[2] is not None], dtype=float)
    slant = 0.
    if len(slopes) >= max(5, math.ceil(len(metrics)*.24)):
        center = float(np.median(slopes))
        agreement = float(np.mean((slopes > .02) if center > 0 else (slopes < -.02)))
        if abs(center) > .035 and agreement >= .70 and float(np.median(np.abs(slopes-center))) <= .065:
            slant = clip(center*.54*confidence, -.11, .11)
    return {"profileId": profile_id, "style": {
        "weight": round(weight, 4),
        "slant": round(slant, 4),
        "width": round(width, 4),
        "samples": len(metrics),
        "strokeRatio": round(float(stroke), 4),
        "aspectRatio": round(float(aspect), 4),
        "slantSamples": len(slopes),
    }}


def main():
    try:
        if len(sys.argv) != 3:
            raise ProfileError()
        result = measure_profile(sys.argv[1], sys.argv[2])
    except ProfileError:
        result = {"error": "profile"}
    except (sqlite3.Error, OSError, ValueError, SyntaxError):
        result = {"error": "worker"}
    print(json.dumps(result, ensure_ascii=True, separators=(",", ":")), flush=True)


if __name__ == "__main__":
    main()
