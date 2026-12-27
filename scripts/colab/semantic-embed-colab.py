#!/usr/bin/env python3
"""
GPU-эмбеддинг и 100% точный блочный матричный поиск семантических пар (М5б)
для Google Colab (A100 / H100 / L4 / T4) поверх `google-colab-cli`.

Вход:  gzipped JSONL (`{"h": "<text_hash>", "t": "<embed_text>"}`)
Выход:
  1. `--pairs-out`: gzipped TSV `hash_a\thash_b\tcosine` (100% точный GPU X @ X.T)
  2. `--vectors-out` (опционально): бинарный gzip с int8-векторами для `data/embeddings.db`
  3. `--stats-out` (опционально): JSON со статистикой, гистограммой косинусов и метаданными
"""

import argparse
import gzip
import json
import math
import os
import struct
import sys
import time
from pathlib import Path

import numpy as np
import torch
import torch.nn.functional as F

MODELS = {
    "harrier-27b": {
        "repo": "microsoft/harrier-oss-v1-27b",
        "pooling": "last",
        "prefix": "Instruct: Retrieve semantically similar text\nQuery: ",
        "trust_remote_code": False,
        "mrl": False,
        "default_batch": 64,
        "min_vram_gb": 68,
    },
    "qwen3-8b": {
        "repo": "Qwen/Qwen3-Embedding-8B",
        "pooling": "last",
        "prefix": "Instruct: Retrieve semantically similar text\nQuery: ",
        "trust_remote_code": False,
        "mrl": True,
        "default_batch": 128,
        "min_vram_gb": 19,
    },
    "pplx-4b": {
        "repo": "perplexity-ai/pplx-embed-v1-4b",
        "pooling": "mean",
        "prefix": "",
        "trust_remote_code": True,
        "mrl": True,
        "default_batch": 64,
        "min_vram_gb": 10,
    },
    "harrier-0.6b": {
        "repo": "microsoft/harrier-oss-v1-0.6b",
        "pooling": "last",
        "prefix": "Instruct: Retrieve semantically similar text\nQuery: ",
        "trust_remote_code": False,
        "mrl": False,
        "default_batch": 512,
        "min_vram_gb": 4,
    },
}


def pick_model(choice: str, vram_gb: float) -> str:
    if choice != "auto":
        if choice not in MODELS:
            raise ValueError(f"Unknown model key: {choice}. Valid: {list(MODELS)}")
        return choice
    if vram_gb >= 68:
        return "harrier-27b"
    if vram_gb >= 19:
        return "qwen3-8b"
    if vram_gb >= 10:
        return "pplx-4b"
    return "harrier-0.6b"


def last_token_pool(last_hidden_states: torch.Tensor, attention_mask: torch.Tensor) -> torch.Tensor:
    left_padding = (attention_mask[:, -1].sum() == attention_mask.shape[0])
    if left_padding:
        return last_hidden_states[:, -1]
    seq_lens = attention_mask.sum(dim=1) - 1
    batch_size = last_hidden_states.shape[0]
    return last_hidden_states[torch.arange(batch_size, device=last_hidden_states.device), seq_lens]


def mean_pool(last_hidden_states: torch.Tensor, attention_mask: torch.Tensor) -> torch.Tensor:
    mask = attention_mask.unsqueeze(-1).to(last_hidden_states.dtype)
    summed = (last_hidden_states * mask).sum(dim=1)
    counts = mask.sum(dim=1).clamp(min=1e-9)
    return summed / counts


def load_texts(path: str):
    hashes = []
    texts = []
    fixed_surrogates = 0
    opener = gzip.open if path.endswith(".gz") else open
    with opener(path, "rt", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            obj = json.loads(line)
            raw_t = str(obj["t"] or "")
            clean_t = raw_t.encode("utf-8", errors="replace").decode("utf-8")
            if clean_t != raw_t:
                fixed_surrogates += 1
            hashes.append(obj["h"])
            texts.append(clean_t)
    if fixed_surrogates:
        print(f"[init] sanitized {fixed_surrogates} strings with lone UTF-16 surrogates", flush=True)
    return hashes, texts


def compute_embeddings(
    hashes,
    texts,
    model_key: str,
    batch_size: int,
    max_length: int,
    search_dim: int,
    checkpoint_path: str | None,
):
    from transformers import AutoModel, AutoTokenizer

    spec = MODELS[model_key]
    repo = spec["repo"]
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    use_bf16 = torch.cuda.is_available() and torch.cuda.get_device_capability(0)[0] >= 8
    dtype = torch.bfloat16 if use_bf16 else torch.float16

    n = len(texts)
    if checkpoint_path and os.path.exists(checkpoint_path):
        meta_path = checkpoint_path + ".meta.json"
        if os.path.exists(meta_path):
            meta = json.loads(Path(meta_path).read_text("utf-8"))
            if meta.get("model_key") == model_key and meta.get("count") == n and meta.get("search_dim") == search_dim:
                print(f"[embed] loading checkpoint {checkpoint_path} ({n} x {meta['dim']} fp16)", flush=True)
                return np.load(checkpoint_path)

    print(f"[embed] loading {repo} (dtype={dtype}, pooling={spec['pooling']}, batch={batch_size})", flush=True)
    t0 = time.time()
    tokenizer = AutoTokenizer.from_pretrained(repo, trust_remote_code=spec["trust_remote_code"])
    if spec["pooling"] == "last":
        tokenizer.padding_side = "left"
    if tokenizer.pad_token is None and tokenizer.eos_token is not None:
        tokenizer.pad_token = tokenizer.eos_token

    model_kwargs = {
        "dtype": dtype,
        "trust_remote_code": spec["trust_remote_code"],
    }
    try:
        model = AutoModel.from_pretrained(repo, attn_implementation="sdpa", **model_kwargs)
    except Exception:
        model = AutoModel.from_pretrained(repo, **model_kwargs)
    model.to(device)
    model.eval()
    print(f"[embed] model loaded in {time.time() - t0:.1f}s", flush=True)

    prefix = spec["prefix"]
    # Sort by length to minimize wasted padding tokens
    order = sorted(range(n), key=lambda i: len(texts[i]))
    out_arr = None
    out_dim = None
    resume_from = 0

    part_path = (checkpoint_path + ".partial.npy") if checkpoint_path else None
    part_meta = (checkpoint_path + ".partial.json") if checkpoint_path else None
    if part_path and part_meta and os.path.exists(part_path) and os.path.exists(part_meta):
        pm = json.loads(Path(part_meta).read_text("utf-8"))
        if pm.get("model_key") == model_key and pm.get("count") == n and pm.get("search_dim") == search_dim:
            out_arr = np.load(part_path)
            out_dim = int(out_arr.shape[1])
            resume_from = int(pm.get("processed", 0))
            print(f"[embed] resuming from partial checkpoint: {resume_from}/{n} ({100.0 * resume_from / n:.1f}%)", flush=True)

    t_start = time.time()
    processed = resume_from
    last_log = t_start
    last_save = resume_from

    with torch.inference_mode():
        for start in range(resume_from, n, batch_size):
            idxs = order[start : start + batch_size]
            batch_texts = [prefix + texts[i] for i in idxs]
            enc = tokenizer(
                batch_texts,
                padding=True,
                truncation=True,
                max_length=max_length,
                return_tensors="pt",
            )
            enc = {k: v.to(device, non_blocking=True) for k, v in enc.items()}

            outputs = model(**enc)
            hidden = outputs.last_hidden_state
            if spec["pooling"] == "last":
                emb = last_token_pool(hidden, enc["attention_mask"])
            else:
                emb = mean_pool(hidden, enc["attention_mask"])

            emb = emb.float()
            if spec["mrl"] and search_dim > 0 and emb.shape[1] > search_dim:
                emb = emb[:, :search_dim]
            emb = F.normalize(emb, p=2, dim=1)
            emb_fp16 = emb.to(torch.float16).cpu().numpy()

            if out_arr is None:
                out_dim = emb_fp16.shape[1]
                out_arr = np.empty((n, out_dim), dtype=np.float16)

            out_arr[idxs] = emb_fp16
            processed += len(idxs)
            now = time.time()
            if part_path and (processed - last_save >= 30000):
                np.save(part_path, out_arr)
                Path(part_meta).write_text(
                    json.dumps({"model_key": model_key, "count": n, "search_dim": search_dim, "processed": processed}),
                    encoding="utf-8",
                )
                last_save = processed
                print(f"[embed] saved partial checkpoint at {processed}/{n}", flush=True)
            if now - last_log >= 15 or processed == n:
                done_now = processed - resume_from
                rate = done_now / max(now - t_start, 1e-6)
                eta = (n - processed) / max(rate, 1e-6)
                print(
                    f"[embed] {processed}/{n} ({100.0 * processed / n:.1f}%) | "
                    f"{rate:.1f} txt/s | ETA {eta / 60:.1f}m",
                    flush=True,
                )
                last_log = now

    del model
    torch.cuda.empty_cache()

    if checkpoint_path:
        np.save(checkpoint_path, out_arr)
        Path(checkpoint_path + ".meta.json").write_text(
            json.dumps({"model_key": model_key, "repo": repo, "count": n, "dim": out_dim, "search_dim": search_dim}),
            encoding="utf-8",
        )
        for p in (part_path, part_meta):
            if p and os.path.exists(p):
                os.remove(p)
        print(f"[embed] saved checkpoint {checkpoint_path} ({out_arr.nbytes / 1e6:.1f} MB)", flush=True)

    return out_arr


def exact_gpu_pair_search(
    emb_fp16: np.ndarray,
    hashes: list[str],
    min_cosine: float,
    block_size: int,
    max_per_row: int,
    pairs_out: str,
):
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    n, d = emb_fp16.shape
    print(f"[search] exact GPU matmul on {n} x {d} fp16 (min_cosine={min_cosine}, block={block_size})", flush=True)

    # Try keeping whole matrix on GPU (e.g. 400K x 1024 x 2B = 800MB, 400K x 5376 x 2B = 4.3GB)
    x_gpu = torch.from_numpy(emb_fp16).to(device)
    # Ensure exact unit norm in fp16/fp32
    norms = torch.linalg.norm(x_gpu.float(), dim=1, keepdim=True).clamp(min=1e-9)
    x_gpu = (x_gpu.float() / norms).to(torch.float16)

    hist_bins = [0.85, 0.88, 0.90, 0.92, 0.94, 0.96, 0.98]
    hist_counts = {str(b): 0 for b in hist_bins}
    hist_floor = min(min_cosine, 0.85)

    t0 = time.time()
    written = 0
    capped_rows = 0
    last_log = t0

    with gzip.open(pairs_out, "wt", encoding="utf-8", compresslevel=6) as out:
        for i0 in range(0, n, block_size):
            i1 = min(i0 + block_size, n)
            q = x_gpu[i0:i1]  # (B, D)

            # Upper triangle only: compare rows [i0:i1] against cols [i0:n]
            # Split columns in chunks so sims buffer never OOMs
            col_chunk = 65536
            row_hits_idx = [[] for _ in range(i1 - i0)]
            row_hits_cos = [[] for _ in range(i1 - i0)]

            for j0 in range(i0, n, col_chunk):
                j1 = min(j0 + col_chunk, n)
                sims = torch.mm(q, x_gpu[j0:j1].t())  # (B, C) fp16

                if j0 == i0:
                    # Mask diagonal and lower triangle
                    tri = torch.tril(torch.ones((i1 - i0, j1 - j0), dtype=torch.bool, device=device))
                    sims.masked_fill_(tri, -1.0)

                # Histogram check (cheap)
                for b in hist_bins:
                    if b >= hist_floor:
                        hist_counts[str(b)] += int((sims >= b).sum().item())

                mask = sims >= min_cosine
                nz = torch.nonzero(mask, as_tuple=False)
                if nz.numel() > 0:
                    vals = sims[nz[:, 0], nz[:, 1]].float().cpu().numpy()
                    rows = nz[:, 0].cpu().numpy()
                    cols = (nz[:, 1] + j0).cpu().numpy()
                    for r, c, v in zip(rows, cols, vals):
                        row_hits_idx[r].append(int(c))
                        row_hits_cos[r].append(float(v))

            # Write per-row (apply max_per_row cap to prevent template explosion)
            for r in range(i1 - i0):
                cols = row_hits_idx[r]
                if not cols:
                    continue
                vals = row_hits_cos[r]
                if max_per_row > 0 and len(cols) > max_per_row:
                    capped_rows += 1
                    top_idx = np.argpartition(vals, -max_per_row)[-max_per_row:]
                    cols = [cols[k] for k in top_idx]
                    vals = [vals[k] for k in top_idx]
                ha = hashes[i0 + r]
                for c, v in zip(cols, vals):
                    out.write(f"{ha}\t{hashes[c]}\t{v:.4f}\n")
                    written += 1

            now = time.time()
            if now - last_log >= 15 or i1 == n:
                pct = 100.0 * (1.0 - ((n - i1) ** 2) / max(n * n, 1))
                print(
                    f"[search] rows {i1}/{n} ({pct:.1f}% pairs) | written={written} | "
                    f"elapsed={now - t0:.1f}s",
                    flush=True,
                )
                last_log = now

    del x_gpu
    torch.cuda.empty_cache()
    print(f"[search] DONE in {time.time() - t0:.1f}s: written={written} pairs, capped_rows={capped_rows}", flush=True)
    print(f"[search] cosine histogram: {json.dumps(hist_counts)}", flush=True)
    return written, capped_rows, hist_counts


def save_quantized_vectors(emb_fp16: np.ndarray, hashes: list[str], store_dim: int, out_path: str):
    n, d = emb_fp16.shape
    dim = min(store_dim, d) if store_dim > 0 else d
    vec = emb_fp16[:, :dim].astype(np.float32)
    norms = np.linalg.norm(vec, axis=1, keepdims=True)
    norms = np.maximum(norms, 1e-9)
    vec = vec / norms
    # Match src/gemini/embeddings.js quantizeVector: round(clamp(v, -1, 1) * 127) as int8
    q = np.clip(np.rint(np.clip(vec, -1.0, 1.0) * 127.0), -127, 127).astype(np.int8)

    with gzip.open(out_path, "wb", compresslevel=5) as f:
        # Header: magic(4) + count(uint32) + dim(uint16)
        f.write(b"FPQ1")
        f.write(struct.pack("<IH", n, dim))
        for h, row in zip(hashes, q):
            hb = h.encode("ascii")
            f.write(struct.pack("<B", len(hb)))
            f.write(hb)
            f.write(row.tobytes())
    size_mb = os.path.getsize(out_path) / 1e6
    print(f"[vectors] saved {n} x {dim}d int8 to {out_path} ({size_mb:.1f} MB)", flush=True)
    return dim


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--input", required=True)
    p.add_argument("--pairs-out", required=True)
    p.add_argument("--vectors-out", default="")
    p.add_argument("--stats-out", default="")
    p.add_argument("--checkpoint", default="/content/emb_checkpoint.npy")
    p.add_argument("--model", default="auto")
    p.add_argument("--batch-size", type=int, default=0)
    p.add_argument("--max-length", type=int, default=256)
    p.add_argument("--search-dim", type=int, default=1024)
    p.add_argument("--store-dim", type=int, default=256)
    p.add_argument("--min-cosine", type=float, default=0.88)
    p.add_argument("--block-size", type=int, default=2048)
    p.add_argument("--max-per-row", type=int, default=30)
    args = p.parse_args()

    if not torch.cuda.is_available():
        raise RuntimeError("CUDA GPU not available in this Colab session!")

    gpu_name = torch.cuda.get_device_name(0)
    vram_gb = torch.cuda.get_device_properties(0).total_memory / (1024 ** 3)
    model_key = pick_model(args.model, vram_gb)
    spec = MODELS[model_key]
    batch_size = args.batch_size if args.batch_size > 0 else spec["default_batch"]
    print(f"[init] GPU={gpu_name} ({vram_gb:.1f} GB) -> model={model_key} ({spec['repo']})", flush=True)

    hashes, texts = load_texts(args.input)
    print(f"[init] loaded {len(hashes)} unique texts from {args.input}", flush=True)
    if len(hashes) < 2:
        print("[init] fewer than 2 texts, nothing to compare.")
        return

    t0 = time.time()
    emb_fp16 = compute_embeddings(
        hashes=hashes,
        texts=texts,
        model_key=model_key,
        batch_size=batch_size,
        max_length=args.max_length,
        search_dim=args.search_dim if spec["mrl"] else 0,
        checkpoint_path=args.checkpoint or None,
    )
    t_embed = time.time() - t0

    t1 = time.time()
    written, capped_rows, hist = exact_gpu_pair_search(
        emb_fp16=emb_fp16,
        hashes=hashes,
        min_cosine=args.min_cosine,
        block_size=args.block_size,
        max_per_row=args.max_per_row,
        pairs_out=args.pairs_out,
    )
    t_search = time.time() - t1

    stored_dim = 0
    if args.vectors_out and spec["mrl"]:
        stored_dim = save_quantized_vectors(emb_fp16, hashes, args.store_dim, args.vectors_out)
    elif args.vectors_out and not spec["mrl"] and emb_fp16.shape[1] <= 1024:
        stored_dim = save_quantized_vectors(emb_fp16, hashes, emb_fp16.shape[1], args.vectors_out)

    stats = {
        "gpu": gpu_name,
        "vram_gb": round(vram_gb, 1),
        "model_key": model_key,
        "repo": spec["repo"],
        "count": len(hashes),
        "search_dim": int(emb_fp16.shape[1]),
        "stored_dim": stored_dim,
        "min_cosine": args.min_cosine,
        "pairs_written": written,
        "capped_rows": capped_rows,
        "histogram": hist,
        "embed_sec": round(t_embed, 1),
        "search_sec": round(t_search, 1),
    }
    print("[done]", json.dumps(stats, ensure_ascii=False), flush=True)
    if args.stats_out:
        Path(args.stats_out).write_text(json.dumps(stats, ensure_ascii=False, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
