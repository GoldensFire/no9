#!/usr/bin/env python3
"""
GPU-OCR кадров стримов SIGame в Google Colab (L4 / T4 / A100) для Задачи №2.

Поддерживает модели декабря 2026:
  - rapidocr-v5  : RapidOCR (ch_PP-OCRv5_det_server + cyrillic_PP-OCRv5_rec_mobile, ONNX CUDA, с точными bbox!)
  - qwen3-vl-4b  : Qwen/Qwen3-VL-4B-Instruct (4B VLM, нативный transformers 5.x, для 360p и вебки)
  - qwen3-vl     : Qwen/Qwen3-VL-8B-Instruct (8B VLM, для L4/A100)
  - paddleocr-vl : PaddlePaddle/PaddleOCR-VL-1.5 (0.9B, специализированный OCR-VLM)

Вход:  tar-архив с `frames-list.jsonl` и `frames/<key>.jpg`
Выход: gzipped JSONL `{key, vodId, t, at, text, lines?, ms, model}`
"""

import argparse
import gzip
import json
import tarfile
import time
from pathlib import Path

import torch
from PIL import Image

VLM_PROMPT = (
    "Выпиши весь текст с экрана игры SIGame (Своя игра): "
    "название пака, все темы раунда с ценами на табло, верхний заголовок вида «Тема, цена». "
    "Выводи только распознанный текст построчно, без пояснений и без выдумывания."
)

MODELS = {
    "rapidocr-v5": {
        "repo": "RapidOCR/PP-OCRv5-server-det+cyrillic-mobile",
        "kind": "rapidocr",
        "default_batch": 1,
    },
    "qwen3-vl-4b": {
        "repo": "Qwen/Qwen3-VL-4B-Instruct",
        "kind": "qwen_vl",
        "prompt": VLM_PROMPT,
        "max_new_tokens": 220,
        "default_batch": 4,
    },
    "qwen3-vl": {
        "repo": "Qwen/Qwen3-VL-8B-Instruct",
        "kind": "qwen_vl",
        "prompt": VLM_PROMPT,
        "max_new_tokens": 220,
        "default_batch": 4,
    },
    "paddleocr-vl": {
        "repo": "PaddlePaddle/PaddleOCR-VL-1.5",
        "kind": "paddleocr_vl",
        "prompt": "OCR:",
        "max_new_tokens": 256,
        "default_batch": 4,
    },
}


def run_rapidocr(items, work: Path, repo: str):
    from rapidocr import RapidOCR, LangRec, OCRVersion, ModelType

    engine = RapidOCR(params={
        "Global.use_cls": False,
        "Det.ocr_version": OCRVersion.PPOCRV5,
        "Det.model_type": ModelType.SERVER,
        "Rec.ocr_version": OCRVersion.PPOCRV5,
        "Rec.lang_type": LangRec.CYRILLIC,
        "Rec.model_type": ModelType.MOBILE,
        "EngineConfig.onnxruntime.use_cuda": True,
    })

    results = []
    errors = 0
    t_start = time.time()
    last_log = t_start

    for idx, item in enumerate(items):
        img_path = str(work / item["file"])
        t0 = time.time()
        try:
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
            # Sort top-to-bottom, left-to-right for cleaner text & board row grouping
            lines.sort(key=lambda l: (l.get("bbox", {}).get("y0", 0) // 16, l.get("bbox", {}).get("x0", 0)))
            results.append({
                "key": item["key"],
                "vodId": item["vodId"],
                "t": item["t"],
                "at": item["at"],
                "text": "\n".join(l["text"] for l in lines),
                "lines": lines,
                "ms": int((time.time() - t0) * 1000),
                "model": repo,
            })
        except Exception as e:
            errors += 1
            results.append({
                "key": item["key"],
                "vodId": item["vodId"],
                "t": item["t"],
                "at": item["at"],
                "text": "",
                "lines": [],
                "error": str(e)[:160],
                "ms": int((time.time() - t0) * 1000),
                "model": repo,
            })

        if idx == 0 and results:
            print(f"[sample #0] {results[0]['key']}: {results[0]['text'].replace(chr(10), ' | ')[:220]}", flush=True)

        now = time.time()
        done = idx + 1
        if now - last_log >= 15 or done == len(items):
            rate = done / max(now - t_start, 1e-6)
            eta = (len(items) - done) / max(rate, 1e-6)
            print(
                f"[rapidocr] {done}/{len(items)} ({100.0 * done / max(len(items), 1):.1f}%) | "
                f"{rate:.2f} img/s | errors={errors} | ETA {eta / 60:.1f}m",
                flush=True,
            )
            last_log = now

    return results, errors, time.time() - t_start


def load_vlm(model_key: str):
    from transformers import AutoModelForImageTextToText, AutoProcessor

    spec = MODELS[model_key]
    repo = spec["repo"]
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    # На Tesla T4 (sm_75) bf16 эмулируется и в ~3-5× медленнее fp16; bf16 включаем только с Ampere+ (sm_80+)
    use_bf16 = torch.cuda.is_available() and torch.cuda.get_device_capability(0)[0] >= 8
    dtype = torch.bfloat16 if use_bf16 else torch.float16
    trust = spec["kind"] == "paddleocr_vl"

    print(f"[init] loading {repo} (dtype={dtype}, trust={trust})", flush=True)
    t0 = time.time()
    processor = AutoProcessor.from_pretrained(repo, trust_remote_code=trust)
    if hasattr(processor, "tokenizer") and processor.tokenizer is not None:
        processor.tokenizer.padding_side = "left"

    try:
        model = AutoModelForImageTextToText.from_pretrained(
            repo, dtype=dtype, attn_implementation="sdpa", trust_remote_code=trust
        )
    except Exception:
        model = AutoModelForImageTextToText.from_pretrained(
            repo, dtype=dtype, trust_remote_code=trust
        )

    model.to(device)
    model.eval()
    print(f"[init] loaded in {time.time() - t0:.1f}s, VRAM={torch.cuda.memory_allocated()/1e9:.2f} GB", flush=True)
    return processor, model, device, spec


def run_vlm_batch(processor, model, device, spec, images: list[Image.Image], max_new_tokens: int) -> list[str]:
    prompt_text = spec["prompt"]
    texts = []
    for img in images:
        messages = [
            {
                "role": "user",
                "content": [
                    {"type": "image", "image": img},
                    {"type": "text", "text": prompt_text},
                ],
            }
        ]
        texts.append(processor.apply_chat_template(messages, tokenize=False, add_generation_prompt=True))

    inputs = processor(text=texts, images=images, padding=True, return_tensors="pt")
    inputs = {k: v.to(device) if hasattr(v, "to") else v for k, v in inputs.items()}

    with torch.inference_mode():
        gen_ids = model.generate(**inputs, max_new_tokens=max_new_tokens, do_sample=False)

    input_len = inputs["input_ids"].shape[1]
    trimmed = gen_ids[:, input_len:]
    decoded = processor.batch_decode(trimmed, skip_special_tokens=True, clean_up_tokenization_spaces=False)
    return [d.strip() for d in decoded]


def run_vlm(items, work: Path, model_key: str, batch_size: int, max_new_tokens: int, max_side: int):
    processor, model, device, spec = load_vlm(model_key)
    bs = batch_size if batch_size > 0 else spec["default_batch"]
    max_toks = max_new_tokens if max_new_tokens > 0 else spec["max_new_tokens"]

    results = []
    errors = 0
    t_start = time.time()
    last_log = t_start

    for start in range(0, len(items), bs):
        chunk = items[start : start + bs]
        imgs = []
        valid_chunk = []
        for item in chunk:
            try:
                im = Image.open(work / item["file"]).convert("RGB")
                if max_side > 0 and max(im.size) > max_side:
                    im.thumbnail((max_side, max_side), Image.Resampling.LANCZOS)
                imgs.append(im)
                valid_chunk.append(item)
            except Exception as e:
                errors += 1
                results.append({
                    "key": item["key"], "vodId": item["vodId"], "t": item["t"], "at": item["at"],
                    "text": "", "error": str(e)[:120], "ms": 0, "model": spec["repo"],
                })

        if not imgs:
            continue

        t0 = time.time()
        try:
            outs = run_vlm_batch(processor, model, device, spec, imgs, max_toks)
            dt_ms = int((time.time() - t0) * 1000 / max(len(imgs), 1))
            for item, text in zip(valid_chunk, outs):
                results.append({
                    "key": item["key"], "vodId": item["vodId"], "t": item["t"], "at": item["at"],
                    "text": text, "ms": dt_ms, "model": spec["repo"],
                })
        except Exception as batch_err:
            print(f"[warn] batch failed ({batch_err}), falling back to bs=1", flush=True)
            torch.cuda.empty_cache()
            for item, im in zip(valid_chunk, imgs):
                t1 = time.time()
                try:
                    out = run_vlm_batch(processor, model, device, spec, [im], max_toks)[0]
                    results.append({
                        "key": item["key"], "vodId": item["vodId"], "t": item["t"], "at": item["at"],
                        "text": out, "ms": int((time.time() - t1) * 1000), "model": spec["repo"],
                    })
                except Exception as single_err:
                    errors += 1
                    results.append({
                        "key": item["key"], "vodId": item["vodId"], "t": item["t"], "at": item["at"],
                        "text": "", "error": str(single_err)[:160], "ms": int((time.time() - t1) * 1000), "model": spec["repo"],
                    })

        if start == 0 and results:
            print(f"[sample #0] {results[0]['key']}: {results[0]['text'].replace(chr(10), ' | ')[:220]}", flush=True)

        now = time.time()
        done = len(results)
        if now - last_log >= 15 or done >= len(items):
            rate = done / max(now - t_start, 1e-6)
            eta = (len(items) - done) / max(rate, 1e-6)
            print(
                f"[vlm] {done}/{len(items)} ({100.0 * done / max(len(items), 1):.1f}%) | "
                f"{rate:.2f} img/s | errors={errors} | ETA {eta / 60:.1f}m",
                flush=True,
            )
            last_log = now

    return results, errors, time.time() - t_start


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--tar", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--stats-out", default="")
    p.add_argument("--work-dir", default="/content/stream_frames")
    p.add_argument("--model", default="rapidocr-v5", choices=list(MODELS.keys()))
    p.add_argument("--batch-size", type=int, default=0)
    p.add_argument("--max-new-tokens", type=int, default=0)
    p.add_argument("--max-side", type=int, default=1024)
    p.add_argument("--limit", type=int, default=0)
    args = p.parse_args()

    gpu_name = torch.cuda.get_device_name(0) if torch.cuda.is_available() else "CPU"
    vram_gb = (torch.cuda.get_device_properties(0).total_memory / (1024 ** 3)) if torch.cuda.is_available() else 0.0
    spec = MODELS[args.model]
    print(f"[init] GPU={gpu_name} ({vram_gb:.1f} GB), model={args.model} ({spec['repo']})", flush=True)

    work = Path(args.work_dir)
    if not (work / "frames-list.jsonl").exists():
        work.mkdir(parents=True, exist_ok=True)
        print(f"[init] extracting {args.tar} -> {work}", flush=True)
        with tarfile.open(args.tar, "r:*") as tf:
            tf.extractall(work)

    items = [json.loads(line) for line in (work / "frames-list.jsonl").read_text("utf-8").splitlines() if line.strip()]
    if args.limit > 0:
        items = items[: args.limit]
    print(f"[init] frames to process: {len(items)}", flush=True)

    if spec["kind"] == "rapidocr":
        results, errors, elapsed = run_rapidocr(items, work, spec["repo"])
    else:
        results, errors, elapsed = run_vlm(items, work, args.model, args.batch_size, args.max_new_tokens, args.max_side)

    with gzip.open(args.out, "wt", encoding="utf-8", compresslevel=6) as f:
        for row in results:
            f.write(json.dumps(row, ensure_ascii=False) + "\n")

    non_empty = sum(1 for r in results if r.get("text"))
    stats = {
        "gpu": gpu_name,
        "vram_gb": round(vram_gb, 1),
        "model_key": args.model,
        "repo": spec["repo"],
        "frames": len(results),
        "non_empty": non_empty,
        "errors": errors,
        "elapsed_sec": round(elapsed, 1),
        "img_per_sec": round(len(results) / max(elapsed, 1e-6), 2),
    }
    print("[done]", json.dumps(stats, ensure_ascii=False), flush=True)
    if args.stats_out:
        Path(args.stats_out).write_text(json.dumps(stats, ensure_ascii=False, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
