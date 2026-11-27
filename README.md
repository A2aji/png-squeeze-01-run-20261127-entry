[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/A2aji/png-squeeze-01-run-20261127-entry/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/A2aji/png-squeeze-01-run-20261127-entry/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

# PNG Squeeze — Lossless PNG Re-encoder

A lossless PNG re-encoder for 1280×720 RGBA screenshots, built for the
make.fun bounty
[png-squeeze-01-run-20261127](https://make.fun/bounty/png-squeeze-01-run-20261127).

`main.ts` (Node 22, no dependencies) decodes each stored PNG, analyses the
pixels, and re-encodes them in the smallest lossless form it can hold
exactly: palette (≤256 colours), grey / grey+alpha, RGB (+tRNS key) or RGBA.
For each form it tries every PNG filter plus per-row heuristics, ranks the
filtered streams by entropy estimate, and deflates the best few with zlib
level 9 — keeping the smallest file. Fully deterministic: two runs write
identical bytes.

Practice set (kit): **score 715,623** vs the house baseline fixed-paeth
1.0.0 at **420,399** — all 8 instances answered losslessly, well inside the
60-second budget for the whole set.

## Run

```sh
node main.ts
# reads $MAKEFUN_INPUT_DIR (default /input), writes $MAKEFUN_OUTPUT_DIR
# (default /output), one image.png per instance id
```

## License

MIT — see `LICENSE`.
