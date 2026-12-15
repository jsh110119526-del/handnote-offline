"""One-shot local Windows OCR and editable Chinese glyph proposals over stdio."""

import base64
import binascii
import io
import json
import math
import os
from pathlib import Path
import subprocess
import sys
import unicodedata

import numpy as np
from PIL import Image, ImageFilter

MAX_SIDE = 1600
MAX_BYTES = 2 * 1024 * 1024
MAX_BOXES = 160

# WinRT receives bytes through an in-memory stream. No temporary photo path or URL is needed.
WIN_OCR = r"""
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Media.Ocr.OcrEngine, Windows.Media.Ocr, ContentType=WindowsRuntime]
$null = [Windows.Globalization.Language, Windows.Globalization, ContentType=WindowsRuntime]
$null = [Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType=WindowsRuntime]
$null = [Windows.Storage.Streams.DataWriter, Windows.Storage.Streams, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
$null = [Windows.Media.Ocr.OcrResult, Windows.Media.Ocr, ContentType=WindowsRuntime]
$lang = [Windows.Globalization.Language]::new('zh-Hans')
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)
if ($null -eq $engine) {
  [Console]::WriteLine('{"error":"ocr-language"}')
  exit
}
$method = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.IsGenericMethodDefinition -and $_.GetParameters().Length -eq 1 -and
  $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
} | Select-Object -First 1
function Await-Operation($operation, [Type]$type) {
  $task = $method.MakeGenericMethod($type).Invoke($null, @($operation))
  return $task.GetAwaiter().GetResult()
}
$stream = [Windows.Storage.Streams.InMemoryRandomAccessStream]::new()
$writer = [Windows.Storage.Streams.DataWriter]::new($stream)
$writer.WriteBytes([Convert]::FromBase64String([Console]::In.ReadToEnd()))
$null = Await-Operation ($writer.StoreAsync()) ([UInt32])
$null = $writer.DetachStream()
$writer.Dispose()
$stream.Seek(0)
$decoder = Await-Operation ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
$bitmap = Await-Operation ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
$result = Await-Operation ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
$lines = @(foreach ($line in $result.Lines) {
  @{text = $line.Text; words = @(foreach ($word in $line.Words) {
    $b = $word.BoundingRect
    @{text = $word.Text; x = $b.X; y = $b.Y; w = $b.Width; h = $b.Height}
  })}
})
[Console]::WriteLine((ConvertTo-Json -InputObject @{lines=$lines; angle=$result.TextAngle} -Depth 6 -Compress))
$bitmap.Dispose()
$stream.Dispose()
"""


def han(char):
    return char == '〇' or unicodedata.name(char, '').startswith(('CJK UNIFIED IDEOGRAPH-', 'CJK COMPATIBILITY IDEOGRAPH-'))


def read_image(payload):
    if not isinstance(payload, dict):
        raise ValueError('input')
    text, width, height = payload.get('image'), payload.get('width'), payload.get('height')
    if type(width) is not int or type(height) is not int or not 24 <= min(width, height) <= max(width, height) <= MAX_SIDE:
        raise ValueError('size')
    if not isinstance(text, str) or not text or len(text) > 4 * math.ceil(MAX_BYTES / 3):
        raise ValueError('size')
    data = base64.b64decode(text, validate=True)
    if not data or len(data) > MAX_BYTES:
        raise ValueError('size')
    with Image.open(io.BytesIO(data), formats=['PNG', 'JPEG']) as image:
        if image.size != (width, height) or getattr(image, 'n_frames', 1) != 1:
            raise ValueError('size')
        rgba = image.convert('RGBA')
    paper = Image.new('RGBA', rgba.size, 'white')
    paper.alpha_composite(rgba)
    return paper.convert('L')


def windows_recognize(image):
    encoded_script = base64.b64encode(WIN_OCR.encode('utf-16-le')).decode('ascii')
    exe = Path(os.environ.get('SystemRoot', r'C:\Windows')) / 'System32/WindowsPowerShell/v1.0/powershell.exe'
    data = io.BytesIO()
    image.save(data, 'PNG')
    result = subprocess.run(
        [str(exe), '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded_script],
        input=base64.b64encode(data.getvalue()), capture_output=True, timeout=12,
        creationflags=subprocess.CREATE_NO_WINDOW,
    )
    if result.returncode:
        return {'error': 'ocr-engine'}
    return json.loads(result.stdout.decode('utf-8-sig'))


def foreground(image):
    gray = np.asarray(image, dtype=np.int16)
    backdrop = np.asarray(image.filter(ImageFilter.GaussianBlur(max(5, min(image.size) / 64))), dtype=np.int16)
    return (backdrop - gray >= 19) & (gray < 222)


def bounds(mask, left, top, right, bottom, pad=2):
    ry, rx = np.nonzero(mask[top:bottom, left:right])
    if len(rx) < 6:
        return left, top, right, bottom, False
    return (max(left, left + int(rx.min()) - pad), max(top, top + int(ry.min()) - pad),
            min(right, left + int(rx.max()) + 1 + pad), min(bottom, top + int(ry.max()) + 1 + pad), True)


def proposal(left, top, right, bottom, label='', review=True):
    return {'x': left, 'y': top, 'w': right - left, 'h': bottom - top,
            'label': label, 'confidence': None, 'review': review}


def word_boxes(word, mask):
    height, width = mask.shape
    text = ''.join(char for char in word['text'] if not char.isspace())
    if not text or not any(han(char) for char in text) or len(text) > 64:
        return []
    left, top = max(0, math.floor(word['x'])), max(0, math.floor(word['y']))
    right, bottom = min(width, math.ceil(word['x'] + word['w'])), min(height, math.ceil(word['y'] + word['h']))
    if right - left < len(text) * 3 or bottom - top < 5:
        return []
    # Find low-ink cut positions near OCR's cumulative character-width estimate.
    weights = np.array([1 if han(char) else .65 for char in text])
    expected = (right - left) * np.cumsum(weights) / weights.sum()
    projection = mask[top:bottom, left:right].sum(axis=0)
    cuts, unclear = [left], []
    for i, center in enumerate(expected[:-1]):
        span = max(2, min(round(weights[i] * (right - left) / weights.sum() * .30), 18))
        begin = max(cuts[-1] + 3, left + int(center) - span)
        end = min(right - 3 * (len(text) - i - 1), left + int(center) + span)
        if begin > end:
            return []
        cut = min(range(begin, end + 1), key=lambda x: (projection[x - left] + .23 * abs(x - left - center), abs(x - left - center)))
        cuts.append(cut)
        unclear.append(projection[cut - left] > max(1, (bottom - top) * .035))
    cuts.append(right)
    boxes = []
    for i, char in enumerate(text):
        if not han(char):
            continue
        a, b, c, d, ink = bounds(mask, cuts[i], top, cuts[i + 1], bottom)
        uncertain = not ink or (i > 0 and unclear[i-1]) or (i < len(unclear) and unclear[i])
        boxes.append(proposal(a, b, c, d, char, uncertain))
    return boxes


def active_intervals(values, max_gap):
    points = np.flatnonzero(values)
    for group in np.split(points, np.flatnonzero(np.diff(points) > max_gap + 1) + 1):
        if len(group):
            yield int(group[0]), int(group[-1]) + 1


def geometric_boxes(mask, covered):
    """Offer blank boxes where the ink has clear gaps and OCR found no glyphs."""
    height, width = mask.shape
    clean = mask.copy()
    clean[clean.sum(axis=1) > width * .60] = False  # long rules on notebook paper
    for top, bottom in active_intervals(clean.sum(axis=1) >= max(3, round(width * .008)), max(2, round(height * .007))):
        line_height = bottom - top
        if not 10 <= line_height <= min(height * .35, 230):
            continue
        columns = clean[top:bottom, :].sum(axis=0) >= 2
        for left, right in active_intervals(columns, max(2, round(line_height * .12))):
            size = right - left
            if not max(5, line_height * .20) <= size <= line_height * 1.45:
                continue
            a, b, c, d, ink = bounds(clean, max(0, left-2), max(0, top-2), min(width, right+2), min(height, bottom+2))
            if not ink or d - b < max(8, line_height * .38):
                continue
            near_label = any(a < box['x'] + box['w'] + 3 and c > box['x'] - 3
                             and b < box['y'] + box['h'] + 3 and d > box['y'] - 3 for box in covered)
            if not near_label:
                yield proposal(a, b, c, d)


def reading_order(boxes):
    lines = []
    middle = lambda box: box['y'] + box['h'] / 2
    for box in sorted(boxes, key=middle):
        if lines:
            current = lines[-1]
            row_y = np.median([middle(item) for item in current])
            row_height = np.median([item['h'] for item in current])
            if middle(box) - row_y <= max(7, .52 * max(box['h'], row_height)):
                current.append(box)
                continue
        lines.append([box])
    return [box for row in lines for box in sorted(row, key=lambda item: item['x'])]


def recognize(image):
    warnings = ['Windows 本机 OCR 不提供逐字置信度，识别标签和裁字框都需要快速校对。']
    try:
        result = windows_recognize(image)
    except (OSError, ValueError, subprocess.SubprocessError):
        result = {'error': 'ocr-engine'}
    if result.get('error') == 'ocr-language':
        warnings.append('此 Windows 没有可用的简体中文 OCR，以下只有按笔画间隔定位的无标签候选框。')
    elif result.get('error'):
        warnings.append('Windows OCR 未完成，以下只有按笔画间隔定位的无标签候选框。')
    if abs(result.get('angle') or 0) > 4:
        warnings.append('检测到文字有倾斜，裁字框可能偏移，建议拍正后重试。')
    mask = foreground(image)
    lines = result.get('lines', [])
    words = [word for line in lines for word in line.get('words', [])]
    labelled = [box for word in words for box in word_boxes(word, mask)]
    known_non_han = [word for word in words if word['text'] and any(char.isdecimal() for char in word['text'])
                     and not any(han(char) for char in word['text'])]
    blanks = list(geometric_boxes(mask, labelled + known_non_han))
    if not labelled or sum(box['review'] for box in labelled) > max(1, len(labelled) * .2):
        warnings.append('部分连笔、竖排或模糊区域无法可靠分字。请校对明显错框；不清楚时建议拍正、靠近并拉开字距后重拍。')
    included_blanks = min(len(blanks), max(0, MAX_BOXES-len(labelled)))
    if included_blanks:
        warnings.append(f'另有 {included_blanks} 个笔画候选没有识别标签，可补字或删除。')
    if len(labelled) + len(blanks) > MAX_BOXES:
        warnings.append(f'只保留前 {MAX_BOXES} 个候选框，建议把照片分成较小的区块再导入。')
    boxes = reading_order((labelled + blanks)[:MAX_BOXES])
    if not boxes:
        warnings.append('没有定位到可用的单字。可补少量框，也可换一张更清楚、字距更大的照片。')
    text = '\n'.join(line['text'] for line in lines if line.get('text'))
    return {'boxes': boxes, 'warnings': warnings, 'text': text, 'width': image.width, 'height': image.height}


def main():
    try:
        text = sys.stdin.buffer.read(MAX_BYTES * 2 + 1)
        if len(text) > MAX_BYTES * 2:
            raise ValueError('size')
        image = read_image(json.loads(text))
    except (ValueError, TypeError, OSError, binascii.Error, Image.DecompressionBombError) as error:
        response = {'error': 'size' if str(error) == 'size' else 'image'}
    else:
        response = recognize(image)
    print(json.dumps(response, ensure_ascii=True), flush=True)


if __name__ == '__main__':
    main()
