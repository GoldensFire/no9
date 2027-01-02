#!/usr/bin/env python3
"""
Постоянный CPU-воркер RapidOCR (PP-OCRv5 server det + cyrillic mobile) для сканера стримов FirePacks.

Читает пути к PNG построчно из stdin и отдаёт однострочный JSON в stdout:
  -> {"ready": true}  (один раз после загрузки ONNX-моделей)
  <- /tmp/twitch-xxx/123_456.png
  -> {"ok": true, "lines": [{"text": "...", "bbox": {"x0": 0, "y0": 0, "x1": 100, "y1": 24}}]}

Флаг --warmup скачивает ONNX-модели в кэш и сразу завершается (для actions/cache в GitHub Actions).
"""

import argparse
import json
import sys


def build_engine(threads: int):
    from rapidocr import LangRec, ModelType, OCRVersion, RapidOCR

    params = {
        "Global.use_cls": False,
        "Det.ocr_version": OCRVersion.PPOCRV5,
        "Det.model_type": ModelType.SERVER,
        "Rec.ocr_version": OCRVersion.PPOCRV5,
        "Rec.lang_type": LangRec.CYRILLIC,
        "Rec.model_type": ModelType.MOBILE,
        "EngineConfig.onnxruntime.use_cuda": False,
        "EngineConfig.onnxruntime.intra_op_num_threads": max(1, int(threads)),
        "EngineConfig.onnxruntime.inter_op_num_threads": 1,
    }
    return RapidOCR(params=params)


def run_frame(engine, img_path: str):
    res = engine(img_path)
    txts = list(res.txts) if getattr(res, "txts", None) is not None else []
    boxes = list(res.boxes) if getattr(res, "boxes", None) is not None else []
    lines = []
    for i, txt in enumerate(txts):
        clean = str(txt or "").strip()
        if not clean:
            continue
        entry = {"text": clean}
        if i < len(boxes) and boxes[i] is not None:
            pts = boxes[i]
            xs = [float(p[0]) for p in pts]
            ys = [float(p[1]) for p in pts]
            entry["bbox"] = {
                "x0": int(round(min(xs))),
                "y0": int(round(min(ys))),
                "x1": int(round(max(xs))),
                "y1": int(round(max(ys))),
            }
        lines.append(entry)
    lines.sort(key=lambda l: (l.get("bbox", {}).get("y0", 0) // 16, l.get("bbox", {}).get("x0", 0)))
    return lines


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--threads", type=int, default=2)
    p.add_argument("--warmup", action="store_true")
    args = p.parse_args()

    engine = build_engine(args.threads)
    if args.warmup:
        print(json.dumps({"warmup": True}), flush=True)
        return

    print(json.dumps({"ready": True}), flush=True)

    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        img_path = line
        if line.startswith("{"):
            try:
                img_path = str(json.loads(line).get("path", "")).strip()
            except Exception:
                img_path = ""
        if not img_path:
            print(json.dumps({"ok": False, "error": "empty path", "lines": []}), flush=True)
            continue
        try:
            lines = run_frame(engine, img_path)
            print(json.dumps({"ok": True, "lines": lines}, ensure_ascii=False), flush=True)
        except Exception as e:
            print(json.dumps({"ok": False, "error": str(e)[:200], "lines": []}, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
