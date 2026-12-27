"""Bundle only the preview workflow and the existing Q6–Q8 Worker sources for Pages."""
import json
from pathlib import Path

root = Path(__file__).resolve().parents[1]
files = [".github/workflows/deploy-preview.yml", "deploy/preview.py", "deploy/worker.py"]
for question in ("q6", "q7", "q8"):
    entry = "worker.js" if question == "q6" else "worker.mjs"
    files.extend([f"{question}/{entry}", f"{question}/wrangler.toml.example"])
bundle = {name: (root / name).read_text() for name in files}
(root / "public/deploy/bundle.json").write_text(json.dumps(bundle, indent=2) + "\n")
