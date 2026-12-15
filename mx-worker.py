"""Private stdio worker for the local handwriting page. No HTTP or network access."""

import base64
import hashlib
import io
import json
import sqlite3
import struct
import sys
import time
import unicodedata
from collections import OrderedDict
from pathlib import Path

import numpy as np
from PIL import Image, ImageOps

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from mx_profile_store import DEFAULT_PROFILE, ProfileError, ProfileStore, valid_profile_id
from mx_structure import load_structural_faces

sys.path.insert(0, str(HERE.parent / 'glyph-lab'))
from run_mx import (FONTS, LAB, REFERENCES, WEIGHT_SHA256, atlas_image, center_mask, font_image,
                    load_generator, postprocess, read_atlas, tensor, verify_checkpoint)

LIMIT = 128
FONT_FILE = FONTS / 'simsun.ttc'
TRIAL_ATLAS = '4e94da061d38721e37c944ee7261920f081354bcad5d3c1744098caf55db8853'
TRIAL_FONT = '1526ac24375f51f6eb73bc2d3f8072dbe4a80a3a65217677c9d9a84f67dab2ab'
TRIAL_IMAGES = 'd4c576911e2d9ad67003fb04350de8593d45ae323d1dda6de11b74e9980111e1'
TRIAL_CHARS = '人大小天地山木林春明好你我书读语字法海清边国经学'
PROFILE = 'mxfont-original-sigmoid-128-simsun-face0-refine-v1'
PHOTO_POLICY = 'photo-v2'


def font_cmap(font):
    """Read the Unicode cmap of the same first TTC face used by Pillow."""
    u16 = lambda pos: struct.unpack_from('>H', font, pos)[0]
    u32 = lambda pos: struct.unpack_from('>I', font, pos)[0]
    face = u32(12) if font[:4] == b'ttcf' else 0
    offsets = range(face + 12, face + 12 + 16 * u16(face + 4), 16)
    cmap = next(u32(pos + 8) for pos in offsets if font[pos:pos + 4] == b'cmap')
    tables = set()
    for idx in range(u16(cmap + 2)):
        pos = cmap + 4 + 8 * idx
        if u16(pos) == 0 or (u16(pos) == 3 and u16(pos + 2) in (1, 10)):
            tables.add(cmap + u32(pos + 4))
    full = [pos for pos in tables if u16(pos) == 12]
    support = set()
    if full:
        for table in full:
            for pos in range(table + 16, table + 16 + 12 * u32(table + 12), 12):
                start, end, glyph = struct.unpack_from('>III', font, pos)
                support.update(range(start + (glyph == 0), end + 1))
        return support
    for table in tables:
        if u16(table) != 4:
            continue
        count = u16(table + 6) // 2
        ends = table + 14
        starts = ends + 2 * count + 2
        deltas = starts + 2 * count
        offsets = deltas + 2 * count
        for offset in range(0, 2 * count, 2):
            start, end = u16(starts + offset), u16(ends + offset)
            delta, relative = u16(deltas + offset), u16(offsets + offset)
            for cp in range(start, end + 1):
                glyph = cp if relative == 0 else u16(offsets + offset + relative + 2 * (cp - start))
                if (relative == 0 or glyph) and (glyph + delta) % 65536:
                    support.add(cp)
    if not support:
        raise ValueError('no Unicode cmap')
    return support


def png_alpha(gray):
    if gray.mode != 'L' or gray.size != (128, 128):
        raise ValueError('invalid model image')
    alpha = ImageOps.invert(gray)
    ink = np.asarray(alpha) >= 128
    if int(ink.sum()) < 17:
        raise ValueError('blank model image')
    _, xs = np.nonzero(ink)
    rgba = Image.new('RGBA', gray.size)
    rgba.putalpha(alpha)
    output = io.BytesIO()
    rgba.save(output, 'PNG')
    return output.getvalue(), int(xs.min() + xs.max() + 1) / 2, int(xs.max() - xs.min() + 1)


class Worker:
    def __init__(self, private=None):
        self.faces = load_structural_faces(FONT_FILE, font_cmap, font_image)
        self.font_hash = self.faces[0].identity
        alpha, bounds = read_atlas()
        self.reference = [atlas_image(alpha, bounds, char) for char in REFERENCES]
        self.default_style_hash = hashlib.sha256(b''.join(im.tobytes() for im in self.reference)).hexdigest()
        if private is None:
            private = HERE.parent / 'handnote-site-private'
        private.mkdir(exist_ok=True)
        self.cache = sqlite3.connect(private / 'mx-glyphs.sqlite', timeout=5)
        self.cache.execute('PRAGMA max_page_count=65536')
        self.cache.execute('''CREATE TABLE IF NOT EXISTS glyph (
            profile TEXT, cp INTEGER, png BLOB, center REAL, width INTEGER, source TEXT,
            UNIQUE(profile, cp))''')
        self.seed_trial(self.namespace_for('default', self.faces[0]))
        self.model = None
        self.torch = None
        self.styles = OrderedDict()
        self.private = private
        self.profile_store = None

    def namespace_for(self, profile_id, face):
        profile = (self.default_style_hash,) if profile_id == 'default' else ('reviewed', PHOTO_POLICY, profile_id)
        return hashlib.sha256('|'.join((PROFILE, WEIGHT_SHA256, face.identity, *profile)).encode()).hexdigest()

    @property
    def profiles(self):
        if self.profile_store is None:
            self.profile_store = ProfileStore(self.private / 'mx-profiles.sqlite', is_han, center_mask)
        return self.profile_store

    def reference_info(self, profile_id):
        if profile_id == 'default':
            name, count, policy = DEFAULT_PROFILE['name'], len(self.reference), 'default-v1'
        else:
            name, count = self.profiles.reference_info(profile_id)
            policy = PHOTO_POLICY
        return {'name': name, 'savedSamples': count, 'usedSamples': count, 'excludedSamples': 0, 'policy': policy}

    def seed_trial(self, namespace):
        # Reuse only the exact checked set from the previous official-weight run.
        if self.font_hash != TRIAL_FONT or hashlib.sha256((HERE / 'dist/reference-ink.js').read_bytes()).hexdigest() != TRIAL_ATLAS:
            return
        try:
            files = [(LAB / 'results/glyphs' / f'U+{ord(char):04X}_{char}.png').read_bytes() for char in TRIAL_CHARS]
            if hashlib.sha256(b''.join(files)).hexdigest() != TRIAL_IMAGES:
                return
            rows = [(namespace, ord(char), *png_alpha(Image.open(io.BytesIO(data))), 'trial')
                    for char, data in zip(TRIAL_CHARS, files, strict=True)]
        except (OSError, ValueError):
            return
        with self.cache:
            self.cache.executemany('INSERT OR IGNORE INTO glyph VALUES (?, ?, ?, ?, ?, ?)', rows)

    def ready_model(self):
        if self.model is not None:
            return
        verify_checkpoint()
        if self.torch is None:
            sys.path.insert(0, str(LAB / 'packages'))
            import torch
            torch.set_num_threads(6)
            torch.set_num_interop_threads(1)
            self.torch = torch
        self.model, _ = load_generator(self.torch)

    def style_for(self, profile_id):
        if profile_id in self.styles:
            self.styles.move_to_end(profile_id)
            return self.styles[profile_id]
        self.ready_model()
        reference = self.reference if profile_id == 'default' else self.profiles.references(profile_id)
        torch = self.torch
        with torch.inference_mode():
            factors = [self.model.factorize(self.model.encode(batch), 0)
                       for batch in tensor(torch, reference).split(4)]
            style = {key: torch.cat([part[key] for part in factors]).mean(0, keepdim=True)
                     for key in factors[0]}
        self.styles[profile_id] = style
        if len(self.styles) > 4:
            self.styles.popitem(last=False)
        return style

    def infer(self, images, profile_style):
        torch = self.torch
        with torch.inference_mode():
            content = self.model.factorize(self.model.encode(tensor(torch, images)), 1)
            style = {key: value.expand(len(images), *value.shape[1:]) for key, value in profile_style.items()}
            results = self.model.decode(self.model.defactorize([style, content]))[:, 0]
            for result in results:
                if not bool(torch.isfinite(result).all()):
                    yield None
                else:
                    raw = result.mul(255).round().to(torch.uint8).cpu().numpy()
                    try:
                        yield png_alpha(postprocess(raw))
                    except ValueError:
                        yield None

    def write(self, rows):
        # Cap the aggregate cache across style/font versions and keep writes atomic.
        with self.cache:
            self.cache.execute('''DELETE FROM glyph WHERE rowid IN (
                SELECT rowid FROM glyph ORDER BY rowid DESC LIMIT -1 OFFSET ?)''', (12000 - len(rows),))
            self.cache.executemany('INSERT OR IGNORE INTO glyph VALUES (?, ?, ?, ?, ?, ?)', rows)

    def generate(self, chars, profile_id='default'):
        if profile_id != 'default' and not self.profiles.has(profile_id):
            raise ProfileError('profile')
        started = time.perf_counter()
        output, missing = {}, []
        namespaces = [(face, self.namespace_for(profile_id, face)) for face in self.faces]
        for char in chars:
            cp = ord(char)
            reason = 'font'
            for face, namespace in namespaces:
                if cp not in face.coverage:
                    continue
                row = self.cache.execute('SELECT png, center, width, source FROM glyph WHERE profile=? AND cp=?',
                                         (namespace, cp)).fetchone()
                if row:
                    output[char] = result_entry('cache', *row, structure=face.name)
                    break
                bitmap = face.render(char, font_image)
                if bitmap is not None:
                    missing.append((char, namespace, face.name, bitmap))
                    break
                reason = 'structure'
            else:
                output[char] = {'status': 'unsupported', 'reason': reason}
        if missing:
            try:
                style = self.style_for(profile_id)
            except Exception:
                for char, _, _, _ in missing:
                    output[char] = {'status': 'failed', 'reason': 'model'}
                return output, round((time.perf_counter() - started) * 1000)
        for pos in range(0, len(missing), 4):
            batch = missing[pos:pos+4]
            inputs = [record[3] for record in batch]
            try:
                images = list(self.infer(inputs, style))
            except Exception:
                images = []
                for bitmap in inputs:
                    try:
                        images.append(next(self.infer([bitmap], style)))
                    except Exception:
                        images.append(None)
            rows = []
            for (char, namespace, structure, _), image in zip(batch, images, strict=True):
                if image is None:
                    output[char] = {'status': 'failed', 'reason': 'image'}
                else:
                    rows.append((namespace, ord(char), *image, 'local'))
                    output[char] = result_entry('generated', *image, 'local', structure=structure)
            if rows:
                try:
                    self.write(rows)
                except sqlite3.Error:
                    for (char, _, _, _), image in zip(batch, images, strict=True):
                        if image is not None:
                            output[char]['cacheSaved'] = False
        return output, round((time.perf_counter() - started) * 1000)


def result_entry(status, png, center, width, source, structure):
    return {'status': status, 'source': source, 'inkCenterX': center, 'inkWidth': width,
            'structure': structure, 'png': base64.b64encode(png).decode('ascii')}


def is_han(char):
    return (isinstance(char, str) and len(char) == 1 and
        (char == '〇' or unicodedata.name(char, '').startswith(('CJK UNIFIED IDEOGRAPH-', 'CJK COMPATIBILITY IDEOGRAPH-'))
         or 0xF900 <= ord(char) <= 0xFA6D or 0xFA70 <= ord(char) <= 0xFAD9
         or 0x2EBF0 <= ord(char) <= 0x2EE5F or 0x2F800 <= ord(char) <= 0x2FA1D
         or 0x30000 <= ord(char) <= 0x3347F))


def valid_chars(chars):
    return (type(chars) is list and 1 <= len(chars) <= LIMIT and all(is_han(char) for char in chars)
            and len(set(chars)) == len(chars))


def dispatch(worker, request):
    operation = request.get('op', 'generate')
    if operation == 'list':
        return {'profiles': worker.profiles.list()}
    if operation == 'save':
        return {'profile': worker.profiles.save(request.get('name'), request.get('samples'))}
    if operation != 'generate':
        return {'error': 'input'}
    chars = request.get('chars')
    profile_id = request.get('profileId', 'default')
    if not valid_chars(chars) or not valid_profile_id(profile_id):
        return {'error': 'input'}
    reference = worker.reference_info(profile_id)
    glyphs, elapsed = worker.generate(chars, profile_id)
    return {'glyphs': glyphs, 'elapsedMs': elapsed, 'profileId': profile_id, 'reference': reference}


def main(private=None):
    worker = None
    for line in sys.stdin:
        request_id = None
        try:
            if len(line) > 1_100_000:
                raise ValueError('oversized message')
            request = json.loads(line)
            request_id = request['id']
            if worker is None:
                worker = Worker(private)
            response = dispatch(worker, request)
        except ProfileError as exc:
            response = {'error': exc.code}
            if exc.index is not None:
                response['index'] = exc.index
        except Exception:
            response = {'error': 'worker'}
        print(json.dumps({'id': request_id, **response}, ensure_ascii=True), flush=True)


if __name__ == '__main__':
    main()
