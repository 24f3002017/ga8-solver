"""Optional FastAPI server exposing local BM25 search and SKILL.md."""
import os
from pathlib import Path

from fastapi import FastAPI, Query
from fastapi.responses import PlainTextResponse

from search import Index

app = FastAPI()
folder = Path(__file__).parent
index = Index(folder)


@app.get("/search")
def search(q: str = Query(min_length=1, max_length=300)):
    return index.search(q)


@app.get("/" + os.environ["SKILL_PATH"].strip("/") + "/SKILL.md", response_class=PlainTextResponse)
def skill():
    return (folder / "SKILL.md").read_text().replace("API_ORIGIN", os.environ["API_ORIGIN"].rstrip("/"))
