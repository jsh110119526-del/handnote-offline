"""One-shot local PaddleOCR worker for the handwriting photo importer."""

import binascii
import contextlib
import importlib.util
import json
import math
import os
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent
REQUIRED_FILES = ("inference.json", "inference.pdiparams", "inference.yml")
MIN_LINE_SCORE = 0.85


def disable_network():
    # Keep optional model/provider discovery offline as well as actual inference.
    def audit(event, _):
        if event in {
            "socket.connect", "socket.getaddrinfo", "socket.gethostbyname",
            "socket.gethostbyaddr", "socket.getnameinfo", "socket.sendto",
        }:
            raise PermissionError("Network is disabled for local photo OCR")

    sys.addaudithook(audit)
    os.environ.update(
        PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK="True",
        HF_HUB_OFFLINE="1",
        TRANSFORMERS_OFFLINE="1",
    )


def load_image_tools():
    spec = importlib.util.spec_from_file_location("local_ocr", HERE / "local-ocr.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def character_centers(text, info):
    """Return CTC positions only if there is a complete monotone association."""
    try:
        steps, groups, columns, _ = info
        if not math.isfinite(steps) or steps <= 0 or len(groups) != len(columns):
            return None
        if "".join(char for group in groups for char in group) != text:
            return None
        if any(len(group) != len(indices) for group, indices in zip(groups, columns)):
            return None
        centers = [(index + 0.5) / steps for row in columns for index in row]
    except (TypeError, ValueError, OverflowError):
        return None
    if not all(0 < x < 1 for x in centers) or any(a >= b for a, b in zip(centers, centers[1:])):
        return None
    return centers


def recognize(image, model, image_tools, detect_lines):
    lines = detect_lines(image)
    warnings = [
        "PaddleOCR 本地识别。先核对字形和裁剪边界，再逐个确认要保存的字。",
    ]
    if not lines:
        warnings.append("没有定位到可用文字行。可手动框字，或切换识别方式后重新识别。")
    boxes, texts = [], []
    uncertain_lines = 0
    if lines:
        crops = [line.image[:, :, ::-1].copy() for line in lines]
        predictions = model.predict(input=crops, batch_size=1, return_word_box=True)
        for line, prediction in zip(lines, predictions, strict=True):
            result = prediction.get("rec_text")
            text, positions = result if isinstance(result, tuple) and len(result) == 2 else (result, None)
            if not isinstance(text, str):
                raise ValueError("invalid model output")
            if text.strip():
                texts.append(text.strip())
            score = float(prediction.get("rec_score", 0))
            centers = character_centers(text, positions) if text and score >= MIN_LINE_SCORE else None
            uncertain_lines += centers is None
            boxes.extend(line.proposals(text, centers=centers) if centers is not None else line.proposals())
    if uncertain_lines:
        warnings.append(f"{uncertain_lines} 行字迹或对齐不够明确，先核对整行识别文字，再自行补字。")
    if lines.truncated:
        warnings.append("已达到单次处理行数上限。其余部分可分开拍照导入。")
    if len(boxes) > image_tools.MAX_BOXES:
        warnings.append(f"仅显示前 {image_tools.MAX_BOXES} 个候选框。可将照片分区导入。")
    boxes = boxes[:image_tools.MAX_BOXES]
    if any(not box["label"] for box in boxes):
        warnings.append("空白标签表示无法可靠对应单字。可填写单字、移动框或删除。")
    return {"boxes": boxes, "warnings": warnings, "text": "\n".join(texts),
            "width": image.width, "height": image.height}


def main():
    disable_network()
    sys.path.insert(0, str(HERE))
    model_dir = Path(sys.argv[1])
    if not all((model_dir / name).is_file() for name in REQUIRED_FILES):
        return {"error": "paddle-missing"}
    os.environ["PADDLE_PDX_CACHE_HOME"] = str(model_dir.parent / "cache")
    try:
        from PIL import Image
        image_tools = load_image_tools()
        from paddle_lines import detect_lines
        from paddleocr import TextRecognition
    except ImportError:
        return {"error": "paddle-missing"}

    try:
        text = sys.stdin.buffer.read(image_tools.MAX_BYTES * 2 + 1)
        if len(text) > image_tools.MAX_BYTES * 2:
            raise ValueError("size")
        image = image_tools.read_image(json.loads(text))
    except (ValueError, TypeError, OSError, binascii.Error, Image.DecompressionBombError) as error:
        return {"error": "size" if str(error) == "size" else "image"}

    model = TextRecognition(model_name="PP-OCRv5_server_rec", model_dir=str(model_dir),
                            device="cpu", cpu_threads=4, enable_mkldnn=False)
    return recognize(image, model, image_tools, detect_lines)


if __name__ == "__main__":
    try:
        with contextlib.redirect_stdout(sys.stderr):
            response = main()
    except Exception:
        # No image data, transcriptions or Python traceback on the request channel.
        response = {"error": "paddle-failed"}
    print(json.dumps(response, ensure_ascii=True), flush=True)
