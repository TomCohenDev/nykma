"""The shots in an unpacked clip (spec.md §6.5): where the camera cuts, found from the frames, and a sheet of each shot's
first, middle and last frame, so the agent (which can't play video) can log what each one shows.

    .venv/Scripts/python py/shots.py <clip dir> [--log public/ads/<slug>/log/<name>.json]

<clip dir> is what `bun run footage` unpacked (numbered frames and meta.json). Writes shots.json and shots-<n>.jpg there,
and, with --log, a log to fill in: one entry per shot (what it shows, the framing, the motion, the stretch worth using,
anything wrong), kept outside gen/ so `--force` never wipes what was written. A log that's already there is kept as it
is; a shot found anew is added to it, never one taken away.

How a cut is found: each frame (at up to 30 a second) is shrunk to 96 px wide and compared with the one before in HSV,
the way PySceneDetect's content detector does. A cut is a difference over 27 (of 255) that's also three times the
running median of the last second, so a pan or a flash of light doesn't count, and shots are at least half a second long.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import cv2
import numpy as np

THRESHOLD = 27.0
RATIO = 3.0
MIN_SHOT = 0.5  # seconds
ROWS = 8  # shots per sheet
TILE_W = 300


def scores(clip: Path, frames: int, step: int) -> list[tuple[int, float]]:
    """(frame number from 1, how different it is from the frame `step` before) for every frame looked at."""
    out, prev = [], None
    for n in range(1, frames + 1, step):
        img = cv2.imread(str(clip / f"{n:05d}.jpg"), cv2.IMREAD_REDUCED_COLOR_4)
        if img is None:
            continue
        small = cv2.resize(img, (96, max(1, round(96 * img.shape[0] / img.shape[1]))), interpolation=cv2.INTER_AREA)
        hsv = cv2.cvtColor(small, cv2.COLOR_BGR2HSV).astype(np.float32)
        if prev is not None:
            out.append((n, float(np.mean(np.abs(hsv - prev)))))
        prev = hsv
    return out


def cuts(found: list[tuple[int, float]], fps: float, step: int) -> list[int]:
    """The frames a new shot starts on."""
    window = max(3, round(fps / step))
    starts, last = [], 1
    for k, (n, d) in enumerate(found):
        before = [x for _, x in found[max(0, k - window): k]]
        base = float(np.median(before)) if before else 0.0
        if d >= THRESHOLD and d >= RATIO * max(base, 1.0) and (n - last) / fps >= MIN_SHOT:
            starts.append(n)
            last = n
    return starts


def tile(clip: Path, n: int, label: str) -> np.ndarray:
    img = cv2.imread(str(clip / f"{n:05d}.jpg"))
    h = round(TILE_W * img.shape[0] / img.shape[1])
    img = cv2.resize(img, (TILE_W, h), interpolation=cv2.INTER_AREA)
    cv2.rectangle(img, (0, h - 26), (TILE_W, h), (0, 0, 0), -1)
    cv2.putText(img, label, (6, h - 8), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (255, 255, 255), 1, cv2.LINE_AA)
    return img


def sheets(clip: Path, shots: list[dict], fps: float) -> list[str]:
    names = []
    for page in range(0, len(shots), ROWS):
        rows = []
        for s in shots[page: page + ROWS]:
            a, b = s["frames"]
            picks = [min(b, a + round(0.2 * fps)), (a + b) // 2, max(a, b - round(0.2 * fps))]
            imgs = [tile(clip, n, f"#{s['n']}  {n / fps:.2f} s") for n in picks]
            head = np.zeros((28, TILE_W * 3 + 8, 3), np.uint8)
            cv2.putText(head, f"shot {s['n']}: {s['from']:.2f}-{s['to']:.2f} s ({s['to'] - s['from']:.1f} s)", (6, 20), cv2.FONT_HERSHEY_SIMPLEX, 0.6, (230, 230, 230), 1, cv2.LINE_AA)
            gap = np.zeros((imgs[0].shape[0], 4, 3), np.uint8)
            rows += [head, np.hstack([imgs[0], gap, imgs[1], gap, imgs[2]]), np.zeros((10, TILE_W * 3 + 8, 3), np.uint8)]
        name = f"shots-{page // ROWS + 1}.jpg"
        cv2.imwrite(str(clip / name), np.vstack(rows), [cv2.IMWRITE_JPEG_QUALITY, 85])
        names.append(name)
    return names


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("clip")
    ap.add_argument("--log", help="the log to fill in, kept outside gen/")
    a = ap.parse_args()
    clip = Path(a.clip)
    meta = json.loads((clip / "meta.json").read_text(encoding="utf-8"))
    fps, frames = float(meta["fps"]), int(meta["frames"])
    step = max(1, round(fps / 30))
    starts = [1, *cuts(scores(clip, frames, step), fps, step)]
    shots = []
    for k, a0 in enumerate(starts):
        b0 = (starts[k + 1] - 1) if k + 1 < len(starts) else frames
        shots.append({"n": k + 1, "from": round((a0 - 1) / fps, 2), "to": round(b0 / fps, 2), "frames": [a0, b0]})
    for old in clip.glob("shots-*.jpg"):
        old.unlink()
    names = sheets(clip, shots, fps)
    (clip / "shots.json").write_text(json.dumps({"clip": meta["name"], "fps": fps, "shots": shots, "sheets": names}, indent=1) + "\n", encoding="utf-8")
    if a.log:
        log_path = Path(a.log)
        log = json.loads(log_path.read_text(encoding="utf-8")) if log_path.exists() else {
            "about": "One entry per shot of the clip, filled in by looking at its sheets (shots-<n>.jpg beside the frames): what it shows, "
                     "the framing (wide, medium, close, detail; the angle), the motion (still, pan, handheld, a move in the shot), "
                     "`use` the seconds worth using, and `flags` (blurry, shaky, overexposed, someone's face, a logo, text). spec.md §6.5.",
            "clip": meta["name"], "shots": []}
        have = {round(s["from"], 1) for s in log["shots"]}
        for s in shots:
            if round(s["from"], 1) not in have:
                log["shots"].append({"n": s["n"], "from": s["from"], "to": s["to"], "what": "", "framing": "", "motion": "", "use": [s["from"], s["to"]], "flags": []})
        log["shots"].sort(key=lambda s: s["from"])
        log_path.parent.mkdir(parents=True, exist_ok=True)
        log_path.write_text(json.dumps(log, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(json.dumps({"shots": len(shots), "sheets": names}))


if __name__ == "__main__":
    main()
