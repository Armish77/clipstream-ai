# BenchLab — Clipvoro benchmark harness + quality gates

Runnable tooling for workstream V3-5. Node ESM, zero new dependencies
(Node builtins + `ffprobe`, which the pipeline already requires).
Why Node: the test suite, caption scorers, export profiles and framing
fixtures it orchestrates are all Node/JSON already — see
`~/workspace/intelligence-v3/BENCHMARK_LAB.md` for the full design.

## Scorecard

```sh
cd ~/workspace/redesign-v3
node tools/benchlab/benchlab.mjs scorecard --pipeline baseline-rc
# -> ~/workspace/intelligence-v3/dashboard/scorecard-<pipeline>-<date>.{json,md}
```

Ingest a future engine's results (e.g. V3-2) as a second scorecard:

```sh
node tools/benchlab/benchlab.mjs ingest --pipeline v3-engine --results <results.json>
```

`results.json` shape (any subset; missing fields become `null`, never guessed):

```json
{ "pipeline": "v3-engine",
  "fixtures": { "mall": { "clipsProduced": 3 }, "nasa": { "clipsProduced": 2 } },
  "captions": {}, "framing": {},
  "runtimeSeconds": 0, "peakRamBytes": 0, "outputBytes": 0 }
```

## Quality gates

```sh
cd ~/workspace/redesign-v3
# full suite first, ONCE, checkpointed (slow on the 1.5-CPU sandbox):
PATH=/home/hatch/wenv/bin:$PATH CLIPSTREAM_PYTHON=/home/hatch/wenv/bin/python \
  node --test tests/*.test.mjs > /tmp/full-suite.log 2>&1
node tools/benchlab/gates.mjs --suite-log /tmp/full-suite.log
# -> ~/workspace/intelligence-v3/dashboard/gates-latest.json (+ per-gate logs)
```

Gates: (a) full suite from the checkpointed log, (b) caption composite
scorer re-run, (c) framing test files, (d) export-profile check,
(e) perf byte budgets measured locally, (f) wallet/media/billing
security test files. A gate that cannot run reports BLOCKED + reason —
never a fake PASS. Exit code is 1 if any gate FAILs.
