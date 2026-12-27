"""Sandbox entrypoint for Wantisari Perps Momentum.

The make.fun sandbox runs this file. Its only job is deterministic:
copy the predicted.gg bind receipt (PREDICTED.json) into the output
folder so the checker can verify which agent this entry is bound to.
The live trading bot lives in node/bot.mjs and runs outside the sandbox.
"""

import shutil
import sys
from pathlib import Path


def copy_receipt() -> Path:
    # Sandbox layout first, then a repo-relative fallback for local runs.
    candidates = [
        (Path("/bot/PREDICTED.json"), Path("/output/PREDICTED.json")),
        (Path("PREDICTED.json"), Path("output/PREDICTED.json")),
        (Path(__file__).resolve().parent / "PREDICTED.json",
         Path(__file__).resolve().parent / "output" / "PREDICTED.json"),
    ]
    for src, dst in candidates:
        if src.is_file():
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(src, dst)
            return dst
    raise FileNotFoundError("PREDICTED.json not found in /bot or repo root")


def main() -> int:
    dst = copy_receipt()
    print(f"copied PREDICTED.json -> {dst}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
