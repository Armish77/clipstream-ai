# V3 Intelligence Engine (prototype, isolated branch — not wired into the app)

Run: `/home/hatch/wenv/bin/python cli.py --video V --transcript T.json --duration D --arch A|B --out O.json [--genre explainer|vlog|podcast]`
Tests: `/home/hatch/wenv/bin/python -m unittest test_engine` (7 tests)
Evaluate baseline vs A vs B: `/home/hatch/wenv/bin/python evaluate.py` (writes ~/workspace/intelligence-v3/work/scores.json)
Full results: ~/workspace/intelligence-v3/INTELLIGENCE_ENGINE_REPORT.md
