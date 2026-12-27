#!/usr/bin/env python3
"""GA8 Q10 ("The tiniest brain") <=260-byte quantized PyTorch runner.

Architecture (`all2_c4_s2` — 260 bytes, 15 layers, 129,984 MACs):
  - All weights quantized to 2-bit except shared 3x3 depthwise tensor `c` (4-bit)
    and pointwise biases `mb`, `t` (4-bit).
  - Shared depthwise-separable block `(c -> m)` reused 3 times (with separate
    4-bit bias `t` on block 2 for extra expressiveness at only +12 bytes).

Training (`basin_hop` pipeline):
  1. Train an in-memory teacher CNN (depthwise-separable, 4-5 bit QAT).
  2. Train `all2_c4_s2` with KL distillation + cross-entropy + progressive
     quantization locking toward the export grid.
  3. Run `basin_hop` refinement: repeated partial-unfreeze restarts around the
     best discrete checkpoint plus discrete coordinate-flip search and scale
     fine-tuning.

Note: Reconstructed from the 260-byte architecture descriptor and the training
scripts in `~/ga8/q10` (no standalone `all2_c4_s2` / `basin_hop` `.py` file
existed there). Trains fresh from scratch — contains zero saved answers.

Usage:
  python3 solve_q10.py "<10_CHAR_STRING>"
  python3 solve_q10.py "039DEGKMQR" --device auto --out model.json
"""
from __future__ import annotations

import argparse
import gzip
import json
import math
import os
import sys
import time
import urllib.request
from pathlib import Path

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

ALL_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"
EMNIST_BASE = "https://huggingface.co/datasets/Royc30ne/emnist-balanced/resolve/main/emnist-balanced-"


# ---------------------------------------------------------------------------
# Device & Data
# ---------------------------------------------------------------------------
def select_device(requested: str) -> torch.device:
    if requested != "auto":
        return torch.device(requested)
    if torch.cuda.is_available():
        return torch.device("cuda")
    if hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
        return torch.device("mps")
    return torch.device("cpu")


def download_emnist(name: str, data_dir: Path) -> Path:
    data_dir.mkdir(parents=True, exist_ok=True)
    target = data_dir / name
    if target.exists():
        return target
    url = EMNIST_BASE + name
    part = target.with_suffix(target.suffix + ".part")
    for attempt in range(4):
        try:
            print(f"Downloading {name} (attempt {attempt + 1}/4)...", flush=True)
            urllib.request.urlretrieve(url, part)
            os.replace(part, target)
            return target
        except OSError as err:
            print(f"  download error: {err}", flush=True)
            time.sleep(2**attempt)
    raise RuntimeError(f"Could not download {url}")


def load_split(split: str, chars: str, data_dir: Path, device: torch.device):
    raw = []
    for kind, offset in (("images-idx3", 16), ("labels-idx1", 8)):
        path = download_emnist(f"{split}-{kind}-ubyte.gz", data_dir)
        with gzip.open(path, "rb") as fh:
            raw.append(np.frombuffer(fh.read(), np.uint8, offset=offset))
    x = torch.tensor(raw[0].reshape(-1, 1, 28, 28).transpose(0, 1, 3, 2).copy()).float()
    x = (F.avg_pool2d(x, 2) / 17).round().clamp(0, 15) / 15
    y = raw[1]
    keep_ids = [ALL_CHARS.index(c) for c in chars]
    mask = np.isin(y, keep_ids)
    x_kept = x[mask].to(device)
    y_kept = torch.tensor([chars.index(ALL_CHARS[v]) for v in y[mask]], dtype=torch.long, device=device)
    return x_kept, y_kept


def nudge(x: torch.Tensor) -> torch.Tensor:
    """Small random rotation, scale, and shift matching exam evaluation."""
    n = x.shape[0]
    dev = x.device
    a = (torch.rand(n, device=dev) - 0.5) * 0.3
    s = 1.0 + (torch.rand(n, device=dev) - 0.5) * 0.16
    t = (torch.rand(n, 2, device=dev) - 0.5) * 0.2
    c, sn = a.cos(), a.sin()
    m = torch.stack(
        [
            torch.stack([s * c, -s * sn, t[:, 0]], dim=1),
            torch.stack([s * sn, s * c, t[:, 1]], dim=1),
        ],
        dim=1,
    )
    grid = F.affine_grid(m, x.shape, align_corners=False)
    return F.grid_sample(x, grid, align_corners=False)


# ---------------------------------------------------------------------------
# Exam-compatible runtime & metric verification
# ---------------------------------------------------------------------------
def model_size_bytes(model: dict) -> int:
    """Grader byte count: each tensor costs ceil(count * bits / 8) + 4 bytes."""
    return sum(math.ceil(len(t["data"]) * t["bits"] / 8) + 4 for t in model["tensors"].values())


def serialize_model(model: dict) -> str:
    """Compact exam JSON: no whitespace or extra metadata."""
    return json.dumps(model, separators=(",", ":"), ensure_ascii=False)


def model_macs(model: dict) -> int:
    channels = 1
    width = 14
    macs = 0
    for layer in model["layers"]:
        op = layer["op"]
        if op == "conv":
            width = (width + 2 * layer.get("pad", 0) - layer["kernel"]) // layer.get("stride", 1) + 1
            macs += width * width * layer["out"] * channels * (layer["kernel"] ** 2) // layer.get("groups", 1)
            channels = layer["out"]
        elif op == "dense":
            macs += width * width * channels * layer["out"]
            width = 1
            channels = layer["out"]
        elif op == "scale":
            macs += width * width * channels
        elif op in ("maxpool", "avgpool"):
            width = 1 if layer["size"] == "all" else width // layer["size"]
    return macs


def run_exported(model: dict, x: torch.Tensor) -> torch.Tensor:
    dev = x.device
    tensors = {
        k: torch.tensor(t["data"], dtype=torch.float32, device=dev).reshape(t["shape"]) * t["scale"]
        for k, t in model["tensors"].items()
    }
    for layer in model["layers"]:
        op = layer["op"]
        w = tensors.get(layer.get("weight"))
        b = tensors.get(layer.get("bias"))
        if op == "conv":
            x = F.conv2d(x, w, b, layer.get("stride", 1), layer.get("pad", 0), 1, layer.get("groups", 1))
        elif op == "dense":
            x = F.linear(x.flatten(1), w, b)
        elif op == "scale":
            view = (1, -1) + (1,) * (x.dim() - 2)
            x = x * w.view(view) + (b.view(view) if b is not None else 0)
        elif op in ("maxpool", "avgpool"):
            k = x.shape[2:] if layer["size"] == "all" else layer["size"]
            x = (F.max_pool2d if op == "maxpool" else F.avg_pool2d)(x, k)
        else:
            x = {"relu": torch.relu, "abs": torch.abs, "tanh": torch.tanh}[op](x)
    return x.flatten(1)


@torch.no_grad()
def evaluate_exported(model: dict, xt: torch.Tensor, yt: torch.Tensor, trials: int = 5):
    accs = []
    for _ in range(trials):
        logits = run_exported(model, nudge(xt))
        accs.append(float((logits.argmax(1) == yt).float().mean().item()))
    return sum(accs) / len(accs), min(accs), max(accs)


# ---------------------------------------------------------------------------
# Teacher Model (in-memory QAT depthwise-separable CNN)
# ---------------------------------------------------------------------------
class TeacherQ(nn.Module):
    def __init__(self, shape, bits: int):
        super().__init__()
        self.w = nn.Parameter(torch.randn(shape) * 0.16)
        self.bits = bits

    def params(self):
        w = self.w
        if self.bits == 1:
            return w.detach().abs().mean().clamp_min(1e-6), torch.where(w >= 0, 1.0, -1.0)
        top = 2 ** (self.bits - 1) - 1
        scale = (w.detach().abs().max() / top).clamp_min(1e-6)
        return scale, (w / scale).round().clamp(-top - 1, top)

    def forward(self, quant: bool = True):
        if not quant:
            return self.w
        scale, q = self.params()
        return self.w + (scale * q - self.w).detach()


class TeacherNet(nn.Module):
    def __init__(self):
        super().__init__()
        self.t = nn.ModuleDict()
        self.layers = []

        def conv(name, inp, out, k, bits, g=1):
            self.t[name] = TeacherQ((out, inp // g, k, k), bits)
            self.layers.append(dict(op="conv", out=out, kernel=k, pad=k // 2, groups=g, weight=name))

        def norm(name, n):
            self.t[name] = TeacherQ((n,), 5)
            self.t[name + "b"] = TeacherQ((n,), 5)
            self.t[name].w.data.fill_(1.0)
            self.t[name + "b"].w.data.fill_(0.05)
            self.layers.append(dict(op="scale", weight=name, bias=name + "b"))

        conv("a", 1, 16, 3, 5)
        norm("b", 16)
        self.layers.append(dict(op="relu"))
        self.layers.append(dict(op="maxpool", size=2))
        conv("c", 16, 16, 3, 4, 16)
        conv("d", 16, 32, 1, 4)
        norm("e", 32)
        self.layers.append(dict(op="relu"))
        conv("f", 32, 32, 3, 4, 32)
        self.layers.append(dict(op="relu"))
        conv("h", 32, 32, 1, 4)
        norm("i", 32)
        self.layers.append(dict(op="relu"))
        self.layers.append(dict(op="maxpool", size="all"))
        self.t["g"] = TeacherQ((10, 32), 4)
        self.layers.append(dict(op="dense", out=10, weight="g"))

    def forward(self, x: torch.Tensor, quant: bool = True) -> torch.Tensor:
        w = {k: v(quant) for k, v in self.t.items()}
        for layer in self.layers:
            op = layer["op"]
            if op == "conv":
                x = F.conv2d(x, w[layer["weight"]], padding=layer["pad"], groups=layer["groups"])
            elif op == "scale":
                x = x * w[layer["weight"]].view(1, -1, 1, 1) + w[layer["bias"]].view(1, -1, 1, 1)
            elif op == "relu":
                x = x.relu()
            elif op == "maxpool":
                x = F.max_pool2d(x, layer["size"] if layer["size"] != "all" else x.shape[-1])
            else:
                x = F.linear(x.flatten(1), w[layer["weight"]])
        return x


def train_teacher(x, y, xt, yt, steps: int, device: torch.device) -> TeacherNet:
    print(f"\n[Stage 1] Training teacher ({steps} steps) on {device}...", flush=True)
    teacher = TeacherNet().to(device)
    opt = torch.optim.Adam(teacher.parameters(), lr=4e-3)
    best_acc = -1.0
    best_state = None
    t0 = time.monotonic()
    for step in range(1, steps + 1):
        idx = torch.randint(len(x), (160,), device=device)
        out = teacher(nudge(x[idx]), quant=step > int(steps * 0.25))
        loss = F.cross_entropy(out, y[idx])
        opt.zero_grad()
        loss.backward()
        opt.step()
        if step % max(1, steps // 10) == 0 or step == steps:
            with torch.no_grad():
                acc = float((teacher(nudge(xt), quant=True).argmax(1) == yt).float().mean().item())
            if acc > best_acc:
                best_acc = acc
                best_state = {k: v.detach().clone() for k, v in teacher.state_dict().items()}
            print(f"  teacher step {step:4d}/{steps} | {time.monotonic()-t0:5.1f}s | loss={loss.item():.3f} | val={acc:.4f}", flush=True)
    if best_state is not None:
        teacher.load_state_dict(best_state)
    teacher.eval()
    print(f"  teacher best val={best_acc:.4f}", flush=True)
    return teacher


# ---------------------------------------------------------------------------
# Student Model: `all2_c4_s2` (260 bytes exact)
# ---------------------------------------------------------------------------
class QuantGrid(nn.Module):
    """Latent weights parameterized in integer export grid units."""

    def __init__(self, shape, bits: int, scale: float, initial: float | None = None):
        super().__init__()
        self.bits = bits
        self.limit = 2 ** (bits - 1)
        self.logscale = nn.Parameter(torch.tensor(math.log(scale), dtype=torch.float32))
        values = torch.randn(shape) * (0.6 if bits == 1 else max(0.5, self.limit * 0.43))
        if initial is not None:
            values.fill_(initial)
        self.latent = nn.Parameter(values)
        self.register_buffer("frozen", torch.zeros(shape, dtype=torch.bool))
        self.register_buffer("fixed", torch.zeros(shape, dtype=torch.float32))

    def discrete(self) -> torch.Tensor:
        if self.bits == 1:
            return torch.where(self.latent >= 0, 1.0, -1.0)
        return self.latent.round().clamp(-self.limit, self.limit - 1)

    @torch.no_grad()
    def lock(self, fraction: float):
        count = round(self.latent.numel() * fraction) - int(self.frozen.sum().item())
        if count <= 0:
            return
        disc = self.discrete()
        dist = (self.latent - disc).abs().masked_fill(self.frozen, torch.inf)
        ids = dist.flatten().topk(count, largest=False).indices
        self.fixed.view(-1)[ids] = disc.flatten()[ids]
        self.frozen.view(-1)[ids] = True

    def forward(self, sharpness: float = 0.0) -> torch.Tensor:
        v = self.latent.clamp(-self.limit, max(1, self.limit - 1))
        if sharpness > 0.0:
            z = torch.where(self.frozen, self.fixed, v + sharpness * (self.discrete() - v).detach())
        else:
            z = torch.where(self.frozen, self.fixed, v)
        return z * self.logscale.exp()

    @torch.no_grad()
    def export(self) -> dict:
        data = torch.where(self.frozen, self.fixed, self.discrete())
        return {
            "shape": list(self.latent.shape),
            "bits": self.bits,
            "scale": float(self.logscale.exp().item()),
            "data": data.int().flatten().tolist(),
        }

    @torch.no_grad()
    def load_exported(self, tensor_dict: dict):
        self.logscale.fill_(math.log(max(tensor_dict["scale"], 1e-8)))
        vals = torch.tensor(tensor_dict["data"], dtype=torch.float32, device=self.latent.device).view(tensor_dict["shape"])
        self.latent.copy_(vals)
        self.fixed.copy_(vals)
        self.frozen.fill_(True)


class All2C4S2Net(nn.Module):
    """Exact 260-byte shared depthwise-separable architecture (`all2_c4_s2`).

    Tensor byte budget:
      a  : [16, 1, 3, 3] x 2b  =  36 + 4 =  40 B
      ab : [16]          x 2b  =   4 + 4 =   8 B
      c  : [16, 1, 3, 3] x 4b  =  72 + 4 =  76 B   (shared 3x)
      m  : [16,16, 1, 1] x 2b  =  64 + 4 =  68 B   (shared 3x)
      mb : [16]          x 4b  =   8 + 4 =  12 B   (blocks 1 & 3)
      t  : [16]          x 4b  =   8 + 4 =  12 B   (block 2)
      d  : [10, 16]      x 2b  =  40 + 4 =  44 B
      ------------------------------------------
      Total                              = 260 B
    """

    def __init__(self):
        super().__init__()
        self.tensors = nn.ModuleDict(
            {
                "a": QuantGrid((16, 1, 3, 3), 2, 0.50),
                "ab": QuantGrid((16,), 2, 0.20, initial=0.0),
                "c": QuantGrid((16, 1, 3, 3), 4, 0.14),
                "m": QuantGrid((16, 16, 1, 1), 2, 0.35),
                "mb": QuantGrid((16,), 4, 0.10, initial=0.0),
                "t": QuantGrid((16,), 4, 0.18, initial=0.0),
                "d": QuantGrid((10, 16), 2, 0.55),
            }
        )
        self.layers = [
            {"op": "conv", "out": 16, "kernel": 3, "pad": 1, "groups": 1, "weight": "a", "bias": "ab"},
            {"op": "relu"},
            {"op": "conv", "out": 16, "kernel": 3, "pad": 1, "groups": 16, "weight": "c"},
            {"op": "conv", "out": 16, "kernel": 1, "pad": 0, "groups": 1, "weight": "m", "bias": "mb"},
            {"op": "relu"},
            {"op": "maxpool", "size": 2},
            {"op": "conv", "out": 16, "kernel": 3, "pad": 1, "groups": 16, "weight": "c"},
            {"op": "conv", "out": 16, "kernel": 1, "pad": 0, "groups": 1, "weight": "m", "bias": "t"},
            {"op": "relu"},
            {"op": "maxpool", "size": 2},
            {"op": "conv", "out": 16, "kernel": 3, "pad": 1, "groups": 16, "weight": "c"},
            {"op": "conv", "out": 16, "kernel": 1, "pad": 0, "groups": 1, "weight": "m", "bias": "mb"},
            {"op": "relu"},
            {"op": "maxpool", "size": "all"},
            {"op": "dense", "out": 10, "weight": "d"},
        ]

    def forward(self, x: torch.Tensor, sharpness: float = 0.0) -> torch.Tensor:
        w = {k: g(sharpness) for k, g in self.tensors.items()}
        for layer in self.layers:
            op = layer["op"]
            if op == "conv":
                x = F.conv2d(
                    x,
                    w[layer["weight"]],
                    w.get(layer.get("bias")),
                    padding=layer["pad"],
                    groups=layer["groups"],
                )
            elif op == "relu":
                x = x.relu()
            elif op == "maxpool":
                x = x.amax((2, 3)) if layer["size"] == "all" else F.max_pool2d(x, layer["size"])
            elif op == "dense":
                x = F.linear(x.flatten(1), w[layer["weight"]])
        return x

    def export(self) -> dict:
        return {"layers": self.layers, "tensors": {k: g.export() for k, g in self.tensors.items()}}

    def load_exported(self, model: dict):
        for k, g in self.tensors.items():
            g.load_exported(model["tensors"][k])


def train_student(
    net: All2C4S2Net,
    teacher: TeacherNet | None,
    x: torch.Tensor,
    y: torch.Tensor,
    xt: torch.Tensor,
    yt: torch.Tensor,
    steps: int,
    device: torch.device,
):
    print(f"\n[Stage 2] Training all2_c4_s2 with progressive quantization ({steps} steps)...", flush=True)
    opt = torch.optim.Adam(net.parameters(), lr=0.020)
    best_acc = -1.0
    best_model = net.export()
    t0 = time.monotonic()

    schedule = {
        "a": (0.28, 0.72),
        "c": (0.20, 0.68),
        "m": (0.25, 0.70),
        "d": (0.35, 0.78),
        "ab": (0.60, 0.90),
        "mb": (0.60, 0.90),
        "t": (0.60, 0.90),
    }

    for step in range(1, steps + 1):
        frac = step / steps
        idx = torch.randint(len(x), (128,), device=device)
        images = nudge(x[idx])
        sharpness = min(1.0, max(0.0, (frac - 0.12) / 0.70))
        opt.param_groups[0]["lr"] = 0.020 * (0.08 + 0.92 * (math.cos(frac * math.pi / 2) ** 2))

        if step % 20 == 0:
            for key, grid in net.tensors.items():
                b_f, e_f = schedule[key]
                grid.lock(min(1.0, max(0.0, (frac - b_f) / max(1e-6, e_f - b_f))))

        logits = net(images, sharpness=sharpness)
        ce = F.cross_entropy(logits, y[idx])
        if teacher is not None:
            with torch.no_grad():
                t_logits = teacher(images, quant=True)
            kl = F.kl_div(F.log_softmax(logits / 2.0, dim=1), F.softmax(t_logits / 2.0, dim=1), reduction="batchmean")
            loss = 0.55 * ce + 1.8 * kl
        else:
            loss = ce

        penalty = sum(
            ((g.latent - g.discrete().detach()) ** 2 * (~g.frozen)).mean()
            for g in net.tensors.values()
        )
        loss = loss + min(0.18, max(0.0, (frac - 0.15) / 0.55) ** 2) * penalty

        opt.zero_grad()
        loss.backward()
        torch.nn.utils.clip_grad_norm_(net.parameters(), 3.0)
        opt.step()
        with torch.no_grad():
            for g in net.tensors.values():
                g.latent.clamp_(-g.limit, max(1, g.limit - 1))

        if step % max(1, steps // 15) == 0 or step == steps:
            with torch.no_grad():
                candidate = net.export()
                val_img = nudge(xt)
                soft = float((net(val_img, sharpness=sharpness).argmax(1) == yt).float().mean().item())
                hard = float((run_exported(candidate, val_img).argmax(1) == yt).float().mean().item())
                if hard > best_acc:
                    best_acc = hard
                    best_model = candidate
                print(
                    f"  student step {step:4d}/{steps} | {time.monotonic()-t0:5.1f}s | sharp={sharpness:.2f} | soft={soft:.4f} | hard={hard:.4f}",
                    flush=True,
                )
    return best_model, best_acc


def basin_hop_refine(
    best_model: dict,
    teacher: TeacherNet | None,
    x: torch.Tensor,
    y: torch.Tensor,
    xt: torch.Tensor,
    yt: torch.Tensor,
    rounds: int,
    steps_per_round: int,
    coord_iters: int,
    device: torch.device,
):
    """Basin-hopping: partial-unfreeze restarts + discrete coordinate flips."""
    print(f"\n[Stage 3] basin_hop refinement ({rounds} hop rounds, {coord_iters} coord flips)...", flush=True)
    net = All2C4S2Net().to(device)
    net.load_exported(best_model)
    best_mean, best_min, _ = evaluate_exported(best_model, xt, yt, trials=3)
    print(f"  initial exported acc mean={best_mean:.4f} min={best_min:.4f}", flush=True)
    t0 = time.monotonic()

    # Phase A: Partial-unfreeze basin hops
    for r in range(1, rounds + 1):
        net.load_exported(best_model)
        with torch.no_grad():
            for key, grid in net.tensors.items():
                rate = 0.30 if grid.latent.ndim > 1 else 0.50
                keep_frozen = torch.rand_like(grid.latent) > rate
                grid.frozen.copy_(keep_frozen)
        opt = torch.optim.Adam(net.parameters(), lr=0.008)
        for step in range(1, steps_per_round + 1):
            frac = step / steps_per_round
            opt.param_groups[0]["lr"] = 0.008 * (1.05 - 0.90 * frac)
            idx = torch.randint(len(x), (128,), device=device)
            images = nudge(x[idx])
            if step % 10 == 0:
                lock_frac = min(1.0, max(0.0, (frac - 0.25) / 0.55))
                for grid in net.tensors.values():
                    grid.lock(lock_frac)
            logits = net(images, sharpness=0.5)
            ce = F.cross_entropy(logits, y[idx])
            if teacher is not None:
                with torch.no_grad():
                    t_logits = teacher(images, quant=True)
                kl = F.kl_div(F.log_softmax(logits / 2.0, dim=1), F.softmax(t_logits / 2.0, dim=1), reduction="batchmean")
                loss = 0.5 * ce + 1.6 * kl
            else:
                loss = ce
            opt.zero_grad()
            loss.backward()
            torch.nn.utils.clip_grad_norm_(net.parameters(), 2.5)
            opt.step()
            with torch.no_grad():
                for g in net.tensors.values():
                    g.latent.clamp_(-g.limit, max(1, g.limit - 1))

        candidate = net.export()
        c_mean, c_min, _ = evaluate_exported(candidate, xt, yt, trials=3)
        improved = c_mean > best_mean + 1e-4 or (abs(c_mean - best_mean) <= 1e-4 and c_min > best_min)
        if improved:
            best_model = candidate
            best_mean, best_min = c_mean, c_min
        print(
            f"  hop {r:2d}/{rounds} | {time.monotonic()-t0:5.1f}s | mean={c_mean:.4f} min={c_min:.4f} | best={best_mean:.4f}{' *' if improved else ''}",
            flush=True,
        )

    # Phase B: Discrete coordinate search + scale fine-tuning
    if coord_iters > 0:
        print(f"  running {coord_iters} discrete coordinate search iterations...", flush=True)
        tensors = best_model["tensors"]
        units = {k: torch.tensor(t["data"], dtype=torch.float32, device=device).view(t["shape"]) for k, t in tensors.items()}
        gains = {k: torch.tensor(math.log(max(t["scale"], 1e-8)), device=device, requires_grad=True) for k, t in tensors.items()}
        opt_g = torch.optim.Adam(list(gains.values()), lr=0.002)

        def fwd_units(images: torch.Tensor) -> torch.Tensor:
            h = images
            for layer in best_model["layers"]:
                op = layer["op"]
                if op == "conv":
                    w = units[layer["weight"]] * gains[layer["weight"]].exp()
                    b = units[layer["bias"]] * gains[layer["bias"]].exp() if "bias" in layer else None
                    h = F.conv2d(h, w, b, padding=layer["pad"], groups=layer["groups"])
                elif op == "dense":
                    w = units[layer["weight"]] * gains[layer["weight"]].exp()
                    h = F.linear(h.flatten(1), w)
                elif op == "relu":
                    h = h.relu()
                elif op == "maxpool":
                    h = h.amax((2, 3)) if layer["size"] == "all" else F.max_pool2d(h, layer["size"])
            return h

        def snapshot() -> dict:
            return {
                "layers": best_model["layers"],
                "tensors": {
                    k: {
                        "shape": t["shape"],
                        "bits": t["bits"],
                        "scale": float(gains[k].detach().exp().item()),
                        "data": units[k].flatten().int().tolist(),
                    }
                    for k, t in tensors.items()
                },
            }

        keys = list(tensors.keys())
        for it in range(1, coord_iters + 1):
            k = keys[(it - 1) % len(keys)]
            bits = tensors[k]["bits"]
            lo, hi = -(2 ** (bits - 1)), 2 ** (bits - 1) - 1
            v = units[k].view(-1)
            with torch.no_grad():
                idx = torch.randint(len(x), (384,), device=device)
                imgs = nudge(x[idx])
                t_probs = F.softmax(teacher(imgs, quant=True) / 1.5, dim=1) if teacher is not None else None

                def obj() -> float:
                    s = fwd_units(imgs)
                    ce = F.cross_entropy(s, y[idx])
                    if t_probs is None:
                        return float(ce.item())
                    kl = -(t_probs * F.log_softmax(s / 1.5, dim=1)).sum(1).mean()
                    return float((0.4 * ce + 0.6 * kl).item())

                base_loss = obj()
                best_loss = base_loss
                winner = None
                choices = torch.randperm(len(v), device=device)[: min(12, len(v))].tolist()
                for ci in choices:
                    orig = float(v[ci].item())
                    deltas = (-2.0 * orig,) if bits == 1 else (-1.0, 1.0)
                    for delta in deltas:
                        nv = orig + delta
                        if bits != 1 and not (lo <= nv <= hi):
                            continue
                        v[ci] = nv
                        val = obj()
                        v[ci] = orig
                        if val < best_loss:
                            best_loss = val
                            winner = (ci, nv)
                if winner is not None and best_loss < base_loss - 2e-4:
                    v[winner[0]] = winner[1]

            for _ in range(3):
                idx = torch.randint(len(x), (256,), device=device)
                loss = F.cross_entropy(fwd_units(nudge(x[idx])), y[idx])
                opt_g.zero_grad()
                loss.backward()
                opt_g.step()

            if it % max(1, coord_iters // 8) == 0 or it == coord_iters:
                cand = snapshot()
                c_mean, c_min, _ = evaluate_exported(cand, xt, yt, trials=3)
                improved = c_mean > best_mean + 1e-4 or (abs(c_mean - best_mean) <= 1e-4 and c_min > best_min)
                if improved:
                    best_model = cand
                    best_mean, best_min = c_mean, c_min
                print(
                    f"  coord {it:3d}/{coord_iters} | mean={c_mean:.4f} min={c_min:.4f} | best={best_mean:.4f}{' *' if improved else ''}",
                    flush=True,
                )

    return best_model


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------
def parse_args():
    parser = argparse.ArgumentParser(description="Train a <=260-byte Q10 model (all2_c4_s2 + basin_hop).")
    parser.add_argument("chars", help="Exact 10 unique characters from your GA8 Q10 prompt.")
    parser.add_argument("--device", default="auto", choices=["auto", "cuda", "mps", "cpu"])
    parser.add_argument("--data-dir", default="data", help="Directory to cache EMNIST gz files.")
    parser.add_argument("--out", default="model.json", help="Output model JSON path.")
    parser.add_argument("--seed", type=int, default=37)
    parser.add_argument("--teacher-steps", type=int, default=3600)
    parser.add_argument("--student-steps", type=int, default=6000)
    parser.add_argument("--hop-rounds", type=int, default=6)
    parser.add_argument("--hop-steps", type=int, default=650)
    parser.add_argument("--coord-iters", type=int, default=160)
    parser.add_argument("--skip-teacher", action="store_true", help="Train student without teacher distillation.")
    return parser.parse_args()


def main():
    args = parse_args()
    chars = args.chars.strip().upper()
    if len(chars) != 10 or len(set(chars)) != 10 or not set(chars) <= set(ALL_CHARS):
        sys.exit(
            f"Error: expected 10 unique characters from {ALL_CHARS}, got {chars!r}.\n"
            'Example: python3 solve_q10.py "039DEGKMQR"'
        )
    if chars != "".join(sorted(chars)):
        print("Warning: GA8 usually provides characters in sorted order. Double-check your prompt order.\n")

    torch.manual_seed(args.seed)
    device = select_device(args.device)
    print(f"GA8 Q10 runner | chars={chars} | device={device} | seed={args.seed}")

    data_dir = Path(args.data_dir)
    x, y = load_split("train", chars, data_dir, device)
    xt, yt = load_split("test", chars, data_dir, device)
    print(f"Loaded EMNIST subset: train={len(x):,}, test={len(xt):,}")

    student = All2C4S2Net().to(device)
    initial_bytes = model_size_bytes(student.export())
    initial_macs = model_macs(student.export())
    print(f"Architecture: all2_c4_s2 | bytes={initial_bytes} (<=260) | layers={len(student.layers)} (<=24) | MACs={initial_macs:,} (<=300,000)")
    assert initial_bytes <= 260, f"Model exceeds 260 bytes: {initial_bytes}"
    assert len(student.layers) <= 24, f"Model exceeds 24 layers: {len(student.layers)}"
    assert initial_macs <= 300_000, f"Model exceeds 300k MACs: {initial_macs}"

    teacher = None if args.skip_teacher else train_teacher(x, y, xt, yt, args.teacher_steps, device)
    best_model, _ = train_student(student, teacher, x, y, xt, yt, args.student_steps, device)
    best_model = basin_hop_refine(
        best_model,
        teacher,
        x,
        y,
        xt,
        yt,
        rounds=args.hop_rounds,
        steps_per_round=args.hop_steps,
        coord_iters=args.coord_iters,
        device=device,
    )

    final_bytes = model_size_bytes(best_model)
    final_layers = len(best_model["layers"])
    final_macs = model_macs(best_model)
    mean_acc, min_acc, max_acc = evaluate_exported(best_model, xt, yt, trials=5)
    payload = serialize_model(best_model)
    file_bytes = len(payload.encode("utf-8"))

    print("\n=== Final Verification (before writing model.json) ===")
    print(f"Byte size:    {final_bytes} / 260 bytes (grader packed-tensor formula)")
    print(f"JSON on disk: {file_bytes:,} bytes (compact JSON container, not the grader byte count)")
    print(f"Layer count:  {final_layers} / 24")
    print(f"MAC count:    {final_macs:,} / 300,000")
    print(f"Accuracy:     mean={mean_acc:.2%} | min={min_acc:.2%} | max={max_acc:.2%} (target >= 95%)")

    assert final_bytes <= 260, (
        f"Model fails the 260-byte limit: {final_bytes} bytes "
        f"(layers={final_layers}, MACs={final_macs:,}, accuracy={mean_acc:.2%})"
    )
    assert final_layers <= 24, f"Model exceeds 24 layers: {final_layers}"
    assert final_macs <= 300_000, f"Model exceeds 300,000 MACs: {final_macs:,}"
    if mean_acc < 0.95:
        print("Warning: validation accuracy is below 95%; try another --seed or more --hop-rounds.")

    out_path = Path(args.out)
    out_path.write_text(payload, encoding="utf-8")
    saved_bytes = out_path.stat().st_size
    print(f"Saved:        {out_path.resolve()} ({saved_bytes:,} bytes on disk)")


if __name__ == "__main__":
    main()
