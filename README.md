[![make.fun · diff-speed-01-run-20261126](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/bounty/diff-speed-01-run-20261126?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)
[![rank](https://make.fun/badge/diff-speed-01-run-20261126/drazotvn/makefun-diff-speed/rank.svg)](https://make.fun/bounty/diff-speed-01-run-20261126/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)
[![reward](https://make.fun/badge/diff-speed-01-run-20261126/drazotvn/makefun-diff-speed/reward.svg)](https://make.fun/bounty/diff-speed-01-run-20261126?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)

# Fast line diff (makefun-diff/1 compatible)

A dependency-free ES module whose `run({ old, new })` returns exactly the patch
string makefun-diff 1.0.0 returns for the same two texts — the same header line,
the same hunks with up to 3 context lines, the same edit script chosen by
Myers's greedy furthest-reaching search with the deletion winning ties — only
faster.

How it is faster:

- Lines are interned to integer ids once per call (a `Map` from line text to
  id), so every comparison inside the search is an integer comparison.
- The search keeps its V rows in `Int32Array` snapshots, one per edit count,
  instead of a linked list of path objects per diagonal; the winning path is
  recovered by walking the snapshots back, re-deriving the forward pass's
  choice at each level.
- The patch is assembled by pushing string pieces into a single array and
  joining once, so no per-line string is ever built.

## Files

- `solve.js` — the diff itself; exports `run(input)`.
- `main.ts` — the harness driver: reads `/input/cases.json`, answers each case
  with `run`, writes `/output/answers.json`.

## License

MIT — see `LICENSE`.
