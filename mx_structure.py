"""Verified local Windows faces used solely for MX-Font content inputs."""

import hashlib

from PIL import ImageFont


class StructureFace:
    def __init__(self, path, name, font_cmap):
        data = path.read_bytes()
        self.font = ImageFont.truetype(str(path), 150, index=0)
        self.coverage = font_cmap(data)
        self.identity = hashlib.sha256(data).hexdigest()
        self.name = name
        missing = self.font.getmask('\U0010FFFF', mode='L')
        self.missing = (missing.size, bytes(missing))

    def render(self, char, font_image):
        mask = self.font.getmask(char, mode='L')
        if not mask.getbbox() or (mask.size, bytes(mask)) == self.missing:
            return None
        try:
            return font_image(self.font, char)
        except ValueError:
            return None


def load_structural_faces(primary, font_cmap, font_image):
    faces = [StructureFace(primary, '宋体', font_cmap)]
    # Keep the original face first to preserve its content inputs and existing cache.
    for filename, name, probe in [('SimsunExtG.ttf', '宋体扩展 G', '𰻞'), ('simsunb.ttf', '宋体扩展 B', '𪚥')]:
        try:
            face = StructureFace(primary.with_name(filename), name, font_cmap)
            if ord(probe) in face.coverage and face.render(probe, font_image) is not None:
                faces.append(face)
        except (OSError, RuntimeError, ValueError):
            # Supplemental faces are optional on other Windows installations.
            continue
    return faces
