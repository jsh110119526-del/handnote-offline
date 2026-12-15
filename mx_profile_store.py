"""Private persistence for reviewed, normalized reference glyphs only."""

import base64
import binascii
import hashlib
import io
import re
import sqlite3
import struct
import unicodedata

from PIL import Image, ImageOps

MIN_SAMPLES = 4
MAX_SAMPLES = 48
MAX_PROFILES = 32
MAX_PNG_SIZE = 24 * 1024
MAX_SIDE = 256
DEFAULT_PROFILE = {'id': 'default', 'name': '默认笔迹', 'count': 16}
PROFILE_ID = re.compile(r'[0-9a-f]{64}\Z')


class ProfileError(ValueError):
    def __init__(self, code, index=None):
        super().__init__(code)
        self.code = code
        self.index = index


def valid_profile_id(value):
    return isinstance(value, str) and (value == 'default' or PROFILE_ID.fullmatch(value) is not None)


def decode_sample(encoded, center_mask):
    if not isinstance(encoded, str) or not 32 <= len(encoded) <= (MAX_PNG_SIZE + 2) // 3 * 4:
        raise ValueError('sample size')
    data = base64.b64decode(encoded, validate=True)
    if len(data) < 45 or len(data) > MAX_PNG_SIZE or data[:16] != b'\x89PNG\r\n\x1a\n\0\0\0\rIHDR':
        raise ValueError('sample must be PNG')
    width, height = struct.unpack_from('>II', data, 16)
    if not (8 <= width <= MAX_SIDE and 8 <= height <= MAX_SIDE):
        raise ValueError('sample dimensions')

    # Decode only single-image PNGs. Text, animation, profile and other metadata
    # are unnecessary for a grayscale reference and may expand on decoding.
    chunks = []
    pos = 8
    saw_data = False
    while pos + 12 <= len(data):
        size = struct.unpack_from('>I', data, pos)[0]
        end = pos + size + 12
        kind = data[pos + 4:pos + 8]
        if end > len(data) or size > MAX_PNG_SIZE:
            raise ValueError('PNG chunk size')
        if ((kind == b'IHDR' and pos != 8) or kind in (b'acTL', b'fcTL', b'fdAT')
                or (kind == b'IEND' and size != 0)):
            raise ValueError('sample must contain one image')
        if kind in (b'IHDR', b'PLTE', b'IDAT', b'tRNS', b'IEND'):
            chunks.append(data[pos:end])
        saw_data |= kind == b'IDAT'
        pos = end
        if kind == b'IEND':
            break
    if pos != len(data) or not saw_data or chunks[-1][4:8] != b'IEND':
        raise ValueError('PNG terminator')

    with Image.open(io.BytesIO(data[:8] + b''.join(chunks)), formats=('PNG',)) as image:
        rgba = image.convert('RGBA')
        paper = Image.new('RGB', rgba.size, 'white')
        paper.paste(rgba, mask=rgba.getchannel('A'))
    ink = ImageOps.invert(paper.convert('L'))
    dark = sum(ink.histogram()[64:])
    if not max(8, width * height * 0.001) <= dark <= width * height * 0.7:
        raise ValueError('reference has too little or too much ink')
    return center_mask(ink, 96)


class ProfileStore:
    def __init__(self, filename, is_han, center_mask):
        self.is_han = is_han
        self.center_mask = center_mask
        self.db = sqlite3.connect(filename, timeout=5, isolation_level=None)
        self.db.execute('PRAGMA foreign_keys=ON')
        self.db.execute('PRAGMA max_page_count=16384')
        self.db.executescript('''
            CREATE TABLE IF NOT EXISTS style (
                id TEXT PRIMARY KEY, name TEXT NOT NULL, count INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS style_sample (
                profile TEXT NOT NULL REFERENCES style(id) ON DELETE CASCADE,
                cp INTEGER NOT NULL, png BLOB NOT NULL, PRIMARY KEY(profile, cp)
            );
        ''')

    def list(self):
        return [DEFAULT_PROFILE, *[{'id': row[0], 'name': row[1], 'count': row[2]}
                                    for row in self.db.execute('SELECT id,name,count FROM style ORDER BY rowid')]]

    def has(self, profile_id):
        return profile_id == 'default' or self.db.execute('SELECT 1 FROM style WHERE id=?', (profile_id,)).fetchone() is not None

    def reference_info(self, profile_id):
        row = self.db.execute('''SELECT name,count,(SELECT COUNT(*) FROM style_sample WHERE profile=style.id)
                                 FROM style WHERE id=?''', (profile_id,)).fetchone()
        if row is None or row[1] != row[2] or not MIN_SAMPLES <= row[2] <= MAX_SAMPLES:
            raise ProfileError('profile')
        name, count, _ = row
        return name, count

    def references(self, profile_id):
        # Encode every reviewed crop in deterministic order. The worker batches the
        # encoder, so the 48-sample import ceiling still bounds peak work.
        rows = self.db.execute('SELECT png FROM style_sample WHERE profile=? ORDER BY cp', (profile_id,))
        references = []
        for (data,) in rows:
            with Image.open(io.BytesIO(data), formats=('PNG',)) as image:
                if image.size != (128, 128) or image.mode != 'L':
                    raise ProfileError('profile')
                references.append(image.copy())
        if not MIN_SAMPLES <= len(references) <= MAX_SAMPLES:
            raise ProfileError('profile')
        return references

    def save(self, name, samples):
        if (not isinstance(name, str) or not 1 <= len(name.strip()) <= 48
                or any(unicodedata.category(ch).startswith('C') for ch in name)):
            raise ProfileError('input')
        if not isinstance(samples, list) or not MIN_SAMPLES <= len(samples) <= MAX_SAMPLES:
            raise ProfileError('samples')
        normalized = {}
        for index, sample in enumerate(samples):
            if not isinstance(sample, dict) or set(sample) != {'char', 'png'} or not self.is_han(sample['char']):
                raise ProfileError('samples', index)
            cp = ord(sample['char'])
            if cp in normalized:
                raise ProfileError('samples', index)
            try:
                normalized[cp] = decode_sample(sample['png'], self.center_mask)
            except (ValueError, OSError, binascii.Error, SyntaxError) as exc:
                raise ProfileError('samples', index) from exc
        digest = hashlib.sha256(b'handnote-reviewed-reference-v1\0')
        samples_to_save = []
        for cp, image in sorted(normalized.items()):
            digest.update(struct.pack('>I', cp))
            digest.update(image.tobytes())
            output = io.BytesIO()
            image.save(output, 'PNG')
            samples_to_save.append((cp, output.getvalue()))
        profile_id = digest.hexdigest()
        self.db.execute('BEGIN IMMEDIATE')
        try:
            saved = self.db.execute('SELECT name,count FROM style WHERE id=?', (profile_id,)).fetchone()
            if saved:
                existing_name, count = saved
                result = {'id': profile_id, 'name': existing_name, 'count': count}
            else:
                if self.db.execute('SELECT COUNT(*) FROM style').fetchone()[0] >= MAX_PROFILES:
                    raise ProfileError('profile-limit')
                result = {'id': profile_id, 'name': name.strip(), 'count': len(normalized)}
                self.db.execute('INSERT INTO style VALUES (?,?,?)', (profile_id, result['name'], result['count']))
                self.db.executemany('INSERT INTO style_sample VALUES (?,?,?)',
                                    [(profile_id, cp, data) for cp, data in samples_to_save])
            self.db.commit()
        except BaseException:
            self.db.rollback()
            raise
        return result
