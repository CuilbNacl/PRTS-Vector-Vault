#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
扫描 library/ 目录并增量同步 data/catalog.json（跨平台通用脚本）。
保留已有条目的 id、author、license、sourceUrl、tags 等元数据。

用法:
    python3 scripts/rebuild_catalog.py
"""

import hashlib
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
LIBRARY_DIR = ROOT / "library"
CATALOG_FILE = ROOT / "data" / "catalog.json"
ALLOWED_EXTS = {".svg", ".ai", ".eps"}


def extract_svg_meta(path: Path):
    try:
        head = path.read_bytes()[:2500].decode("utf-8", errors="ignore")
        vb = re.search(r'viewBox\s*=\s*["\']([^"\']+)["\']', head)
        w = re.search(r'<svg[^>]*\bwidth\s*=\s*["\']([^"\']+)["\']', head)
        h = re.search(r'<svg[^>]*\bheight\s*=\s*["\']([^"\']+)["\']', head)
        return (
            vb.group(1).strip() if vb else "",
            w.group(1).strip() if w else "",
            h.group(1).strip() if h else "",
        )
    except OSError:
        return "", "", ""


def main() -> int:
    existing_by_rel = {}
    max_num = 0
    if CATALOG_FILE.is_file():
        try:
            old_items = json.loads(CATALOG_FILE.read_text(encoding="utf-8-sig"))
            for it in old_items:
                if not isinstance(it, dict):
                    continue
                m = re.search(r"(\d+)$", str(it.get("id") or ""))
                if m:
                    max_num = max(max_num, int(m.group(1)))
                rel = str(it.get("relPath") or "").replace("\\", "/")
                if rel:
                    existing_by_rel[rel] = it
        except (OSError, json.JSONDecodeError):
            pass

    new_items = []
    if LIBRARY_DIR.is_dir():
        for cat_dir in sorted(p for p in LIBRARY_DIR.iterdir() if p.is_dir()):
            cat = cat_dir.name
            for f in sorted(p for p in cat_dir.iterdir() if p.is_file() and p.suffix.lower() in ALLOWED_EXTS):
                rel = f"library/{cat}/{f.name}"
                prev = existing_by_rel.get(rel)
                raw_bytes = f.read_bytes()
                ext = f.suffix.lstrip(".").lower()
                vb, w_str, h_str = extract_svg_meta(f) if ext == "svg" else ("", "", "")

                if prev:
                    entry = dict(prev)
                    entry["name"] = f.stem
                    entry["fileName"] = f.name
                    entry["ext"] = ext
                    entry["category"] = cat
                    entry["relPath"] = rel
                    entry["size"] = len(raw_bytes)
                    entry["hash"] = hashlib.sha256(raw_bytes).hexdigest()[:12]
                    if vb:
                        entry["viewBox"] = vb
                    if w_str:
                        entry["width"] = w_str
                    if h_str:
                        entry["height"] = h_str
                    entry.setdefault("author", "")
                    entry.setdefault("description", "")
                    entry.setdefault("license", "非商用同人授权")
                    entry.setdefault("sourceUrl", "")
                else:
                    max_num += 1
                    entry = {
                        "id": f"ARK-{max_num:04d}",
                        "name": f.stem,
                        "fileName": f.name,
                        "ext": ext,
                        "category": cat,
                        "author": "",
                        "description": "",
                        "license": "非商用同人授权",
                        "sourceUrl": "",
                        "tags": [ext.upper()],
                        "size": len(raw_bytes),
                        "hash": hashlib.sha256(raw_bytes).hexdigest()[:12],
                        "relPath": rel,
                        "viewBox": vb,
                        "width": w_str,
                        "height": h_str,
                    }
                new_items.append(entry)

    CATALOG_FILE.parent.mkdir(parents=True, exist_ok=True)
    tmp = CATALOG_FILE.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(new_items, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    tmp.replace(CATALOG_FILE)
    print(f"Rebuilt catalog.json successfully: {len(new_items)} items.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
