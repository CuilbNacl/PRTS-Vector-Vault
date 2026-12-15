#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
明日方舟矢量图库 · 本地 HTTP 服务 (Python 3 标准库实现, 零第三方依赖)

用法:
    python scripts/serve.py               # 默认端口 8765, 自动打开浏览器
    python scripts/serve.py --port 9000   # 指定起始端口
    python scripts/serve.py --no-browser  # 不自动打开浏览器

说明:
    - 只绑定 127.0.0.1, 仅本机可访问;
    - 静态文件均以只读方式提供, 不会修改 library/ 或 data/ 中原有文件;
    - 唯一会写入的文件是 data/overrides.json (收藏 / 自定义标签 / 备注)。
"""

import argparse
import base64
import ctypes
import hashlib
import io
import json
import math
import mimetypes
import os
import posixpath
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request
import webbrowser
import zlib
from http import HTTPStatus

try:
    from compression import zstd as _zstd
except Exception:
    _zstd = None
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WEB_DIR = ROOT / "web"
DATA_DIR = ROOT / "data"
LIBRARY_DIR = ROOT / "library"
TRASH_DIR = ROOT / "_trash"
PREVIEW_CACHE_DIR = ROOT / "cache" / "previews"
ORIG_SVG_BACKUP_DIR = ROOT / "cache" / "orig_svg"

try:
    import pypdfium2 as _pdfium
    import pypdfium2.raw as _pdfium_raw
except Exception:
    _pdfium = None
    _pdfium_raw = None

DEFAULT_PORT = 18765
PORT_SCAN_LIMIT = 18795         # 默认端口被占用时, 依次尝试到该端口
BIND_HOST = "127.0.0.1"
MAX_BODY_BYTES = 32 * 1024 * 1024  # 32 MiB, 支持上传多个 SVG/AI 文件
BROWSER_DELAY = 0.5

CATALOG_FILE = DATA_DIR / "catalog.json"
REPORT_FILE = DATA_DIR / "copy_report.json"
OVERRIDES_FILE = DATA_DIR / "overrides.json"

EXT_CONTENT_TYPES = {
    ".svg": "image/svg+xml; charset=utf-8",
    ".ai": "application/postscript",
    ".eps": "application/postscript",
}
JSON_CONTENT_TYPE = "application/json; charset=utf-8"
PDF_CONTENT_TYPE = "application/pdf"

# save_overrides / catalog 串行化, 避免并发 POST 互相覆盖
_OVERRIDES_LOCK = threading.Lock()
_CATALOG_LOCK = threading.Lock()
_RENDER_LOCK = threading.Lock()
_CATALOG_MEM = {"mtime": -1.0, "by_id": {}}


def get_catalog_item(item_id: str):
    try:
        mtime = CATALOG_FILE.stat().st_mtime
    except OSError:
        return None
    if _CATALOG_MEM["mtime"] != mtime:
        with _CATALOG_LOCK:
            try:
                mtime2 = CATALOG_FILE.stat().st_mtime
                if _CATALOG_MEM["mtime"] != mtime2:
                    items = json.loads(CATALOG_FILE.read_text(encoding="utf-8-sig"))
                    _CATALOG_MEM["by_id"] = {
                        it.get("id"): it for it in items if isinstance(it, dict) and it.get("id")
                    }
                    _CATALOG_MEM["mtime"] = mtime2
            except (OSError, json.JSONDecodeError):
                return None
    return _CATALOG_MEM["by_id"].get(item_id)


def _parse_hex_rgb(hex_str: str, fallback=(245, 183, 0)):
    s = str(hex_str or "").strip().lstrip("#")
    if len(s) == 3:
        s = "".join(c * 2 for c in s)
    if len(s) == 6:
        try:
            return (int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16))
        except ValueError:
            pass
    return fallback


def apply_color_config_pil(pil_img, cfg: dict):
    """使用 Pillow 对透明底 RGBA 预览图应用纯色/线性渐变着色（可选去除纯白底）。"""
    if not isinstance(cfg, dict):
        return pil_img
    mode = str(cfg.get("mode") or "original")
    if mode not in ("solid", "gradient"):
        return pil_img

    from PIL import Image

    rgba = pil_img.convert("RGBA")
    w, h = rgba.size
    r_ch, g_ch, b_ch, a_ch = rgba.split()

    if cfg.get("removeWhiteBg"):
        # 将近白像素平滑转为透明（适合白底深色线条图）
        gray = rgba.convert("L")
        g_data = gray.tobytes()
        a_data = a_ch.tobytes()
        new_a = bytearray(len(a_data))
        for idx in range(len(a_data)):
            orig_a = a_data[idx]
            if orig_a == 0:
                new_a[idx] = 0
                continue
            lum = g_data[idx]
            if lum >= 245:
                new_a[idx] = 0
            elif lum >= 200:
                factor = (245 - lum) / 45.0
                new_a[idx] = int(orig_a * factor)
            else:
                new_a[idx] = orig_a
        a_ch = Image.frombytes("L", (w, h), bytes(new_a))

    if mode == "solid":
        cr, cg, cb = _parse_hex_rgb(cfg.get("solid"), (0, 0, 0))
        colored = Image.new("RGBA", (w, h), (cr, cg, cb, 255))
        colored.putalpha(a_ch)
        return colored

    # 线性渐变：先生成 256px 渐变带，再按角度投影到 (w, h)
    c1 = _parse_hex_rgb(cfg.get("gradStart"), (245, 183, 0))
    c2 = _parse_hex_rgb(cfg.get("gradEnd"), (249, 115, 22))
    angle = float(cfg.get("gradAngle", 135))
    rad = math.radians(angle - 90.0)
    dx = math.cos(rad)
    dy = math.sin(rad)

    # 低分辨率生成渐变再双线性放大，速度极快且平滑无色带
    gw, gh = min(w, 256), min(h, 256)
    buf = bytearray(gw * gh * 3)
    inv_gw = 1.0 / max(gw - 1, 1)
    inv_gh = 1.0 / max(gh - 1, 1)
    pos = 0
    for y in range(gh):
        ny = y * inv_gh - 0.5
        for x in range(gw):
            nx = x * inv_gw - 0.5
            t = nx * dx + ny * dy + 0.5
            if t < 0.0:
                t = 0.0
            elif t > 1.0:
                t = 1.0
            buf[pos] = int(c1[0] + (c2[0] - c1[0]) * t)
            buf[pos + 1] = int(c1[1] + (c2[1] - c1[1]) * t)
            buf[pos + 2] = int(c1[2] + (c2[2] - c1[2]) * t)
            pos += 3
    grad_img = Image.frombytes("RGB", (gw, gh), bytes(buf))
    if (gw, gh) != (w, h):
        grad_img = grad_img.resize((w, h), Image.Resampling.BILINEAR)
    grad_rgba = grad_img.convert("RGBA")
    grad_rgba.putalpha(a_ch)
    return grad_rgba


def extract_xmp_thumbnail_pil(src_path: Path):
    """当 AI 的 PDF 兼容层为空白/全透明（如外链图片未嵌入、图层隐藏）时，回退提取 XMP 内嵌缩略图。"""
    try:
        from PIL import Image
        data = src_path.read_bytes()
        m = re.search(rb"<xmpGImg:image>(.*?)</xmpGImg:image>", data, re.S)
        if not m:
            return None
        b64 = m.group(1).replace(b"&#xA;", b"").replace(b"&#xD;", b"").replace(b"\r", b"").replace(b"\n", b"").strip()
        raw_img = base64.b64decode(b64)
        return Image.open(io.BytesIO(raw_img)).convert("RGBA")
    except Exception:
        return None


def render_ai_preview_png(src_path: Path, cache_path: Path, max_dim: int, color_cfg=None) -> bool:
    if _pdfium is None:
        return False
    with _RENDER_LOCK:
        if cache_path.is_file() and cache_path.stat().st_size > 0:
            return True
        PREVIEW_CACHE_DIR.mkdir(parents=True, exist_ok=True)
        doc = None
        try:
            pil_img = None
            try:
                doc = _pdfium.PdfDocument(str(src_path))
                if len(doc) >= 1:
                    page = doc[0]
                    w, h = page.get_size()
                    longest = max(float(w), float(h), 1.0)
                    scale = max(min(float(max_dim) / longest, 6.0), 0.25)
                    bmp = page.render(scale=scale, fill_color=(0, 0, 0, 0))
                    cand = bmp.to_pil()
                    # 检查是否为全透明空白（例如外链图片未嵌入或内容在画板外）
                    a_ext = cand.getchannel("A").getextrema()
                    if a_ext and a_ext[1] > 0:
                        pil_img = cand
            except Exception as exc:
                print("[warn] PDFium 渲染 AI 失败，尝试 XMP 缩略图 (%s): %r" % (src_path.name, exc))

            if pil_img is None:
                pil_img = extract_xmp_thumbnail_pil(src_path)
            if pil_img is None:
                return False

            if color_cfg:
                pil_img = apply_color_config_pil(pil_img, color_cfg)
            tmp = cache_path.with_suffix(".png.tmp")
            pil_img.save(str(tmp), format="PNG", optimize=False)
            os.replace(tmp, cache_path)
            return True
        except Exception as exc:
            print("[warn] 渲染 AI 预览失败 (%s): %r" % (src_path.name, exc))
            return False
        finally:
            if doc is not None:
                try:
                    doc.close()
                except Exception:
                    pass


def _pdf_mat_mul(m1, m2):
    a1, b1, c1, d1, e1, f1 = m1
    a2, b2, c2, d2, e2, f2 = m2
    return (
        a1 * a2 + c1 * b2,
        b1 * a2 + d1 * b2,
        a1 * c2 + c1 * d2,
        b1 * c2 + d1 * d2,
        a1 * e2 + c1 * f2 + e1,
        b1 * e2 + d1 * f2 + f1,
    )


def _extract_pdfium_paths(container, is_form: bool, parent_mat, page_h: float, out_paths: list) -> None:
    raw = _pdfium_raw
    cnt = raw.FPDFFormObj_CountObjects(container) if is_form else raw.FPDFPage_CountObjects(container)
    for i in range(cnt):
        obj = raw.FPDFFormObj_GetObject(container, i) if is_form else raw.FPDFPage_GetObject(container, i)
        # 跳过 AI/PDF 中的隐藏/未激活对象
        if hasattr(raw, "FPDFPageObj_GetIsActive"):
            is_active = ctypes.c_int(1)
            if raw.FPDFPageObj_GetIsActive(obj, ctypes.byref(is_active)) and not is_active.value:
                continue
        otype = raw.FPDFPageObj_GetType(obj)
        mat = raw.FS_MATRIX()
        if raw.FPDFPageObj_GetMatrix(obj, ctypes.byref(mat)):
            cur_mat = _pdf_mat_mul(parent_mat, (mat.a, mat.b, mat.c, mat.d, mat.e, mat.f))
        else:
            cur_mat = parent_mat

        if otype == raw.FPDF_PAGEOBJ_FORM:
            _extract_pdfium_paths(obj, True, cur_mat, page_h, out_paths)
        elif otype == raw.FPDF_PAGEOBJ_PATH:
            nseg = raw.FPDFPath_CountSegments(obj)
            if nseg <= 0:
                continue
            a, b, c, d, e, f = cur_mat
            d_parts = []
            bez_buf = []
            for s in range(nseg):
                seg = raw.FPDFPath_GetPathSegment(obj, s)
                stype = raw.FPDFPathSegment_GetType(seg)
                px, py = ctypes.c_float(), ctypes.c_float()
                raw.FPDFPathSegment_GetPoint(seg, ctypes.byref(px), ctypes.byref(py))
                tx = a * px.value + c * py.value + e
                ty = b * px.value + d * py.value + f
                sx, sy = tx, page_h - ty
                if stype == raw.FPDF_SEGMENT_MOVETO:
                    bez_buf.clear()
                    d_parts.append(f"M{sx:.2f} {sy:.2f}")
                elif stype == raw.FPDF_SEGMENT_LINETO:
                    bez_buf.clear()
                    d_parts.append(f"L{sx:.2f} {sy:.2f}")
                elif stype == raw.FPDF_SEGMENT_BEZIERTO:
                    bez_buf.append((sx, sy))
                    if len(bez_buf) == 3:
                        (x1, y1), (x2, y2), (x3, y3) = bez_buf
                        d_parts.append(f"C{x1:.2f} {y1:.2f} {x2:.2f} {y2:.2f} {x3:.2f} {y3:.2f}")
                        bez_buf.clear()
                if raw.FPDFPathSegment_GetClose(seg):
                    d_parts.append("Z")
            if not d_parts:
                continue

            fillmode = ctypes.c_int(0)
            stroke = ctypes.c_int(0)
            raw.FPDFPath_GetDrawMode(obj, ctypes.byref(fillmode), ctypes.byref(stroke))
            if not fillmode.value and not stroke.value:
                continue

            attrs = [f'd="{" ".join(d_parts)}"']
            if fillmode.value:
                fr, fg, fb, fa = ctypes.c_uint(), ctypes.c_uint(), ctypes.c_uint(), ctypes.c_uint()
                raw.FPDFPageObj_GetFillColor(obj, ctypes.byref(fr), ctypes.byref(fg), ctypes.byref(fb), ctypes.byref(fa))
                attrs.append(f'fill="#{fr.value:02x}{fg.value:02x}{fb.value:02x}"')
                if fa.value < 255:
                    attrs.append(f'fill-opacity="{fa.value / 255.0:.3f}"')
                if fillmode.value == raw.FPDF_FILLMODE_ALTERNATE:
                    attrs.append('fill-rule="evenodd"')
            else:
                attrs.append('fill="none"')

            if stroke.value:
                sr, sg, sb, sa = ctypes.c_uint(), ctypes.c_uint(), ctypes.c_uint(), ctypes.c_uint()
                raw.FPDFPageObj_GetStrokeColor(obj, ctypes.byref(sr), ctypes.byref(sg), ctypes.byref(sb), ctypes.byref(sa))
                sw = ctypes.c_float(1.0)
                raw.FPDFPageObj_GetStrokeWidth(obj, ctypes.byref(sw))
                scale_factor = math.hypot(a, b) or 1.0
                eff_sw = max(sw.value * scale_factor, 0.2)
                attrs.append(f'stroke="#{sr.value:02x}{sg.value:02x}{sb.value:02x}"')
                if sa.value < 255:
                    attrs.append(f'stroke-opacity="{sa.value / 255.0:.3f}"')
                attrs.append(f'stroke-width="{eff_sw:.2f}"')
                attrs.append('stroke-linecap="round"')
                attrs.append('stroke-linejoin="round"')

            out_paths.append("  <path " + " ".join(attrs) + "/>")


def _extract_ai_private_ps(data: bytes) -> bytes:
    streams = re.findall(rb"stream\r?\n(.*?)\r?\nendstream", data, re.S)
    chunks = []
    for s in streams:
        if _zstd is not None and b"%AI24_ZStandard_Data" in s:
            idx = s.find(b"%AI24_ZStandard_Data") + len(b"%AI24_ZStandard_Data")
            try:
                chunks.append(_zstd.decompress(s[idx:]))
            except Exception:
                pass
        elif b"%AI12_CompressedData" in s:
            idx = s.find(b"x\x9c")
            if idx >= 0:
                try:
                    chunks.append(zlib.decompress(s[idx:]))
                except Exception:
                    pass
    return b"\n".join(chunks)


def _convert_ai_private_to_svg(src_path: Path):
    """回退解析 AI 私有流（支持画板外的纯矢量路径，跳过隐藏图层与参考位图）。"""
    ps = _extract_ai_private_ps(src_path.read_bytes())
    if not ps:
        return None
    ps = re.sub(rb"%AI5_BeginRaster.*?%AI5_EndRaster", b"", ps, flags=re.S)
    text = ps.decode("latin1", errors="ignore")

    layer_visible = True
    in_compound = False
    compound_segs = []
    cur_segs = []
    cur_pt = (0.0, 0.0)
    fill_color = "#000000"
    stroke_color = "#000000"
    stroke_w = 1.0
    raw_items = []
    xs, ys = [], []

    def add_pt(x, y):
        xs.append(x)
        ys.append(y)

    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("%"):
            continue
        parts = line.split()
        op = parts[-1]
        if op == "Lb" and len(parts) >= 2:
            layer_visible = (parts[0] != "0")
            continue
        if op == "LB":
            layer_visible = True
            continue
        if not layer_visible:
            continue

        try:
            if op == "Xa" and len(parts) >= 4:
                r, g, b = float(parts[-4]), float(parts[-3]), float(parts[-2])
                fill_color = f"#{int(max(0, min(1, r))*255):02x}{int(max(0, min(1, g))*255):02x}{int(max(0, min(1, b))*255):02x}"
            elif op == "XA" and len(parts) >= 4:
                r, g, b = float(parts[-4]), float(parts[-3]), float(parts[-2])
                stroke_color = f"#{int(max(0, min(1, r))*255):02x}{int(max(0, min(1, g))*255):02x}{int(max(0, min(1, b))*255):02x}"
            elif op == "g" and len(parts) >= 2:
                v = int(max(0.0, min(1.0, float(parts[-2]))) * 255)
                fill_color = f"#{v:02x}{v:02x}{v:02x}"
            elif op == "G" and len(parts) >= 2:
                v = int(max(0.0, min(1.0, float(parts[-2]))) * 255)
                stroke_color = f"#{v:02x}{v:02x}{v:02x}"
            elif op == "k" and len(parts) >= 5:
                c, m, y, k = float(parts[-5]), float(parts[-4]), float(parts[-3]), float(parts[-2])
                r = int(255 * max(0, 1 - c) * max(0, 1 - k))
                g = int(255 * max(0, 1 - m) * max(0, 1 - k))
                b = int(255 * max(0, 1 - y) * max(0, 1 - k))
                fill_color = f"#{r:02x}{g:02x}{b:02x}"
            elif op == "w" and len(parts) >= 2:
                stroke_w = float(parts[-2])
            elif op == "*u":
                in_compound = True
                compound_segs = []
            elif op == "*U":
                if compound_segs:
                    raw_items.append((compound_segs, fill_color, None, stroke_w, True))
                in_compound = False
                compound_segs = []
            elif op == "m" and len(parts) >= 3:
                x, y = float(parts[-3]), float(parts[-2])
                cur_pt = (x, y)
                add_pt(x, y)
                cur_segs.append(("M", x, y))
            elif op in ("l", "L") and len(parts) >= 3:
                x, y = float(parts[-3]), float(parts[-2])
                cur_pt = (x, y)
                add_pt(x, y)
                cur_segs.append(("L", x, y))
            elif op in ("c", "C") and len(parts) >= 7:
                x1, y1, x2, y2, x3, y3 = [float(v) for v in parts[-7:-1]]
                add_pt(x1, y1)
                add_pt(x2, y2)
                add_pt(x3, y3)
                cur_pt = (x3, y3)
                cur_segs.append(("C", x1, y1, x2, y2, x3, y3))
            elif op in ("v", "V") and len(parts) >= 5:
                x2, y2, x3, y3 = [float(v) for v in parts[-5:-1]]
                x1, y1 = cur_pt
                add_pt(x2, y2)
                add_pt(x3, y3)
                cur_pt = (x3, y3)
                cur_segs.append(("C", x1, y1, x2, y2, x3, y3))
            elif op in ("y", "Y") and len(parts) >= 5:
                x1, y1, x3, y3 = [float(v) for v in parts[-5:-1]]
                add_pt(x1, y1)
                add_pt(x3, y3)
                cur_pt = (x3, y3)
                cur_segs.append(("C", x1, y1, x3, y3, x3, y3))
            elif op in ("f", "F", "s", "S", "b", "B", "n", "N"):
                if cur_segs:
                    if op in ("f", "s", "b"):
                        cur_segs.append(("Z",))
                    if in_compound:
                        compound_segs.extend(cur_segs)
                    elif op not in ("n", "N"):
                        fl = fill_color if op in ("f", "F", "b", "B") else None
                        st = stroke_color if op in ("s", "S", "b", "B") else None
                        raw_items.append((cur_segs, fl, st, stroke_w, False))
                    cur_segs = []
        except ValueError:
            pass

    if not raw_items or not xs:
        return None
    min_x, max_x = min(xs), max(xs)
    min_y, max_y = min(ys), max(ys)
    pad = max(max_x - min_x, max_y - min_y, 1.0) * 0.04
    w = (max_x - min_x) + pad * 2
    h = (max_y - min_y) + pad * 2

    def tx(x):
        return x - min_x + pad

    def ty(y):
        return (max_y - y) + pad

    svg_paths = []
    for segs, fl, st, sw, evenodd in raw_items:
        d = []
        for seg in segs:
            cmd = seg[0]
            if cmd in ("M", "L"):
                d.append(f"{cmd}{tx(seg[1]):.2f} {ty(seg[2]):.2f}")
            elif cmd == "C":
                d.append(f"C{tx(seg[1]):.2f} {ty(seg[2]):.2f} {tx(seg[3]):.2f} {ty(seg[4]):.2f} {tx(seg[5]):.2f} {ty(seg[6]):.2f}")
            elif cmd == "Z":
                d.append("Z")
        attrs = [f'd="{" ".join(d)}"']
        attrs.append(f'fill="{fl}"' if fl else 'fill="none"')
        if fl and evenodd:
            attrs.append('fill-rule="evenodd"')
        if st:
            attrs.append(f'stroke="{st}" stroke-width="{sw:.2f}"')
        svg_paths.append("  <path " + " ".join(attrs) + "/>")

    w_str = f"{w:.2f}".rstrip("0").rstrip(".")
    h_str = f"{h:.2f}".rstrip("0").rstrip(".")
    svg_lines = [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w_str} {h_str}" width="{w_str}" height="{h_str}">',
        *svg_paths,
        "</svg>",
    ]
    return "\n".join(svg_lines) + "\n", f"0 0 {w_str} {h_str}", w_str, h_str, len(svg_paths)


def convert_ai_to_svg_text(src_path: Path):
    """使用 PDFium 真矢量路径抽取将 .ai (PDF 兼容层) 转为标准 SVG 文本（画板为空时自动回退解析 AI 私有流）。"""
    if _pdfium is None or _pdfium_raw is None:
        raise RuntimeError("未安装 pypdfium2，无法执行转换")
    with _RENDER_LOCK:
        doc = None
        try:
            doc = _pdfium.PdfDocument(str(src_path))
            if len(doc) >= 1:
                page = doc[0]
                w, h = page.get_size()
                paths = []
                _extract_pdfium_paths(page.raw, False, (1.0, 0.0, 0.0, 1.0, 0.0, 0.0), float(h), paths)
                if paths:
                    w_str = f"{w:.2f}".rstrip("0").rstrip(".")
                    h_str = f"{h:.2f}".rstrip("0").rstrip(".")
                    svg_lines = [
                        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w_str} {h_str}" width="{w_str}" height="{h_str}">',
                        *paths,
                        "</svg>",
                    ]
                    return "\n".join(svg_lines) + "\n", f"0 0 {w_str} {h_str}", w_str, h_str, len(paths)
        finally:
            if doc is not None:
                try:
                    doc.close()
                except Exception:
                    pass

    # PDF 画板内无路径（例如图形放在画板外部），回退解析 AI 私有矢量流
    priv = _convert_ai_private_to_svg(src_path)
    if priv:
        return priv
    raise ValueError("该 AI 文件未检测到可直接提取的矢量路径（可能为纯位图或未转曲文字）")

INVALID_WIN_NAME_RE = re.compile(r'[<>:"/\\|?*\x00-\x1f]')
WIN_RESERVED_NAMES = {
    "CON", "PRN", "AUX", "NUL",
    "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
    "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
}


def validate_segment(value: str, label: str, is_dir: bool = False) -> str:
    """校验单个文件/目录名片段，禁止路径穿越和 Windows 非法字符。"""
    cleaned = value.strip() if is_dir else value.strip("\r\n\t").lstrip(" ")
    if not cleaned or not cleaned.strip(" ."):
        raise ValueError(f"{label}不能为空")
    if cleaned in (".", "..") or "/" in cleaned or "\\" in cleaned:
        raise ValueError(f"{label}不能包含路径分隔符或相对路径")
    if INVALID_WIN_NAME_RE.search(cleaned):
        raise ValueError(f'{label}不能包含非法字符 (< > : " / \\ | ? *)')
    if is_dir and (cleaned.endswith(".") or cleaned.endswith(" ")):
        raise ValueError(f"{label}（文件夹）不能以点或空格结尾")
    if cleaned.upper().split(".")[0] in WIN_RESERVED_NAMES:
        raise ValueError(f"{label}不能使用 Windows 保留名称")
    return cleaned


def save_catalog_atomic(items: list) -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    tmp = CATALOG_FILE.with_suffix(".json.tmp")
    text = json.dumps(items, ensure_ascii=False, separators=(",", ":"))
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, CATALOG_FILE)

# 首页缺失时给出的占位页 (正常部署下 web/index.html 存在, 不会用到)
FALLBACK_INDEX = (
    "<!doctype html><html lang=\"zh-CN\"><meta charset=\"utf-8\">"
    "<title>明日方舟矢量图库</title>"
    "<body style=\"font-family:system-ui,sans-serif;padding:2rem;line-height:1.7\">"
    "<h1>明日方舟矢量图库 · 本地服务已运行</h1>"
    "<p>未找到 <code>web/index.html</code>, 前端页面尚未就绪。</p>"
    "<p>数据接口可用: "
    "<a href=\"/api/catalog\">/api/catalog</a> · "
    "<a href=\"/data/catalog.json\">/data/catalog.json</a></p>"
    "</body></html>"
).encode("utf-8")


# ---------------------------------------------------------------------------
# 工具函数
# ---------------------------------------------------------------------------

def is_within(path: Path, base: Path) -> bool:
    """判断 path 是否位于 base 内部 (含 base 本身), 大小写不敏感以适配 Windows。"""
    try:
        path.relative_to(base)
        return True
    except ValueError:
        pass
    try:
        norm = lambda p: os.path.normcase(os.path.normpath(str(p)))
        p, b = norm(path), norm(base)
        return p == b or p.startswith(b.rstrip("\\/") + os.sep)
    except (OSError, ValueError):
        return False


def query_flag(query: dict, name: str) -> bool:
    """query 参数是否为真 (如 download=1 / as_pdf=1)。"""
    if name not in query:
        return False
    return urllib.parse.unquote(query[name][0]).strip().lower() in ("1", "true", "yes", "on")


def content_disposition(kind: str, filename: str) -> str:
    """生成同时兼容 HTTP 头 ASCII 限制与中文文件名的 Content-Disposition。"""
    encoded = urllib.parse.quote(filename, safe="")
    fallback = filename.encode("ascii", "replace").decode("ascii").replace('"', "_").replace("?", "_")
    return "%s; filename=\"%s\"; filename*=UTF-8''%s" % (kind, fallback, encoded)


def guess_content_type(path: Path) -> str:
    ext = path.suffix.lower()
    if ext in EXT_CONTENT_TYPES:
        return EXT_CONTENT_TYPES[ext]
    ctype, _ = mimetypes.guess_type(path.name)
    if not ctype:
        return "application/octet-stream"
    if ctype.startswith("text/") or ctype in ("application/javascript", "application/xml"):
        return ctype + "; charset=utf-8"
    return ctype


def parse_json_body(handler: "VaultHandler"):
    """读取并解析请求体 JSON; 失败时返回 (None, 错误信息)。"""
    try:
        length = int(handler.headers.get("Content-Length") or 0)
    except ValueError:
        return None, "Content-Length 无效"
    if length <= 0:
        return None, "请求体为空"
    if length > MAX_BODY_BYTES:
        return None, "请求体过大"
    raw = handler.rfile.read(length)
    try:
        payload = json.loads(raw.decode("utf-8-sig"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        return None, "JSON 解析失败: %s" % exc
    if not isinstance(payload, dict):
        return None, "JSON 请求体必须是对象"
    return payload, None


def load_overrides() -> dict:
    try:
        with open(OVERRIDES_FILE, "r", encoding="utf-8-sig") as fh:
            data = json.load(fh)
    except FileNotFoundError:
        return {}
    except (OSError, json.JSONDecodeError) as exc:
        print("[warn] 读取 overrides.json 失败, 按空处理: %s" % exc)
        return {}
    return data if isinstance(data, dict) else {}


def save_overrides(data: dict) -> None:
    """原子写入 UTF-8 无 BOM (先写临时文件再替换, 避免写一半崩溃损坏数据)。"""
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    tmp = OVERRIDES_FILE.with_name(OVERRIDES_FILE.name + ".tmp")
    with open(tmp, "w", encoding="utf-8", newline="\n") as fh:
        json.dump(data, fh, ensure_ascii=False, indent=2)
        fh.write("\n")
    os.replace(tmp, OVERRIDES_FILE)


# ---------------------------------------------------------------------------
# HTTP 处理器
# ---------------------------------------------------------------------------

class VaultHandler(BaseHTTPRequestHandler):
    server_version = "ArknightsVectorVault/1.0"
    protocol_version = "HTTP/1.1"

    # ---- 通用响应 ---------------------------------------------------------

    def send_payload(self, status: int, body: bytes, content_type: str,
                     extra_headers=None, head_only: bool = False) -> None:
        try:
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-cache")
            for key, value in (extra_headers or []):
                self.send_header(key, value)
            self.end_headers()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            self.close_connection = True
            return
        if not head_only:
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass

    def send_json(self, status: int, payload, head_only: bool = False) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_payload(status, body, JSON_CONTENT_TYPE, extra_headers=[("X-App", "PRTS-Vector-Vault")], head_only=head_only)

    def send_error_json(self, status: int, message: str, head_only: bool = False) -> None:
        self.send_json(status, {"ok": False, "error": message}, head_only=head_only)

    def send_html(self, status: int, body: bytes, head_only: bool = False) -> None:
        self.send_payload(status, body, "text/html; charset=utf-8", head_only=head_only)

    def send_file(self, path: Path, head_only: bool = False,
                  content_type: str = None, extra_headers=None) -> bool:
        """发送磁盘文件 (只读打开); 文件不存在/不可读时返回 False。"""
        try:
            fh = open(path, "rb")
        except (FileNotFoundError, NotADirectoryError):
            return False
        except PermissionError:
            self.send_error_json(HTTPStatus.FORBIDDEN, "无权读取该文件", head_only)
            return True
        with fh:
            try:
                size = os.fstat(fh.fileno()).st_size
            except OSError:
                size = None
            status = HTTPStatus.OK
            start, length = 0, size
            # 仅对非 PDF 文件支持 Range (PDF 交给浏览器本身, 保持简单)
            range_header = self.headers.get("Range")
            if (size is not None and range_header and range_header.startswith("bytes=")
                    and not (content_type or "").startswith("application/pdf")):
                spec = range_header[6:].split(",")[0].strip()
                first, _, last = spec.partition("-")
                try:
                    if first:
                        start = int(first)
                        end = int(last) if last else size - 1
                    else:                       # bytes=-N 表示最后 N 字节
                        start = max(size - int(last), 0)
                        end = size - 1
                except ValueError:
                    start, end = 0, size - 1
                if start >= size:
                    self.send_response(HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
                    self.send_header("Content-Range", "bytes */%d" % size)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return True
                end = min(end, size - 1)
                length = end - start + 1
                status = HTTPStatus.PARTIAL_CONTENT

            self.send_response(status)
            self.send_header("Content-Type", content_type or guess_content_type(path))
            if length is not None:
                self.send_header("Content-Length", str(length))
            self.send_header("Accept-Ranges", "bytes")
            if status == HTTPStatus.PARTIAL_CONTENT:
                self.send_header("Content-Range", "bytes %d-%d/%d" % (start, start + length - 1, size))
            self.send_header("Cache-Control", "no-cache")
            for key, value in (extra_headers or []):
                self.send_header(key, value)
            self.end_headers()
            if head_only:
                return True
            try:
                if start:
                    fh.seek(start)
                remaining = length
                while remaining is None or remaining > 0:
                    chunk = fh.read(256 * 1024 if remaining is None else min(256 * 1024, remaining))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    if remaining is not None:
                        remaining -= len(chunk)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass
        return True

    def log_message(self, fmt, *args):
        try:
            print("[%s] %s - %s" % (time.strftime("%H:%M:%S"), self.address_string(), fmt % args), flush=True)
        except (OSError, ValueError):
            pass  # 控制台被关闭/重定向不可写时不中断请求

    def log_error(self, fmt, *args):
        try:
            print("[error] %s - %s" % (self.address_string(), fmt % args), flush=True)
        except (OSError, ValueError):
            pass

    # ---- 路由 -------------------------------------------------------------

    def do_GET(self):
        self.handle_request(head_only=False)

    def do_HEAD(self):
        self.handle_request(head_only=True)

    def do_POST(self):
        parsed = urllib.parse.urlsplit(self.path)
        path = urllib.parse.unquote(parsed.path)
        try:
            if path == "/api/overrides":
                self.api_save_override()
            elif path == "/api/update-item":
                self.api_update_item()
            elif path == "/api/batch-update-meta":
                self.api_batch_update_meta()
            elif path == "/api/save-svg":
                self.api_save_svg()
            elif path == "/api/save-ai-color":
                self.api_save_ai_color()
            elif path == "/api/convert-ai-to-svg":
                self.api_convert_ai_to_svg()
            elif path == "/api/upload":
                self.api_upload_files()
            elif path == "/api/create-category":
                self.api_create_category()
            elif path == "/api/trash":
                self.api_trash_item()
            elif path == "/api/restore":
                self.api_restore_item()
            elif path == "/api/reveal":
                self.api_reveal()
            else:
                self.send_error_json(HTTPStatus.NOT_FOUND, "未知接口: %s" % path)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass

    def handle_request(self, head_only: bool) -> None:
        try:
            parsed = urllib.parse.urlsplit(self.path)
            # 关键: 先对路径做 UTF-8 解码, 中文目录名才能正确匹配
            path = urllib.parse.unquote(parsed.path, encoding="utf-8", errors="strict")
            query = urllib.parse.parse_qs(parsed.query, keep_blank_values=True)
        except UnicodeDecodeError:
            self.send_error_json(HTTPStatus.BAD_REQUEST, "URL 编码无效", head_only)
            return

        try:
            if path in ("/", "/index.html"):
                self.route_index(head_only)
            elif path == "/api/catalog":
                self.api_catalog(head_only)
            elif path.startswith("/api/preview/"):
                self.api_preview(path[len("/api/preview/"):], query, head_only)
            elif path == "/styles.css" or path == "/app.js":
                self.route_web_file(path[1:], head_only)
            elif path.startswith("/web/"):
                self.route_web_file(path[len("/web/"):], head_only)
            elif path.startswith("/data/"):
                self.route_data_file(path[len("/data/"):], head_only)
            elif path.startswith("/library/"):
                self.route_library_file(path[len("/library/"):], query, head_only)
            elif path.startswith("/_trash/"):
                self.route_trash_file(path[len("/_trash/"):], query, head_only)
            elif path == "/favicon.ico":
                self.send_payload(HTTPStatus.NO_CONTENT, b"", "image/x-icon", head_only=head_only)
            else:
                self.send_error_json(HTTPStatus.NOT_FOUND, "未找到: %s" % path, head_only)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass
        except Exception as exc:  # 兜底, 避免单次请求异常拖垮线程
            print("[error] 处理 %s 失败: %r" % (self.path, exc))
            try:
                self.send_error_json(HTTPStatus.INTERNAL_SERVER_ERROR, "服务器内部错误", head_only)
            except Exception:
                self.close_connection = True

    # ---- 各路由实现 -------------------------------------------------------

    def route_index(self, head_only: bool) -> None:
        index = WEB_DIR / "index.html"
        if not self.send_file(index, head_only, "text/html; charset=utf-8"):
            self.send_html(HTTPStatus.OK, FALLBACK_INDEX, head_only)

    def resolve_static(self, base: Path, rel: str):
        """把 URL 相对路径解析为 base 下的真实文件; 越界或非法时返回 (None, 状态码)。"""
        rel = rel.replace("\\", "/")
        if "\x00" in rel:
            return None, HTTPStatus.BAD_REQUEST
        norm = posixpath.normpath("/" + rel.lstrip("/"))
        if norm in ("/", "/."):
            return None, HTTPStatus.NOT_FOUND
        target = (base / norm.lstrip("/")).resolve()
        if not is_within(target, base.resolve()):
            return None, HTTPStatus.FORBIDDEN
        if not target.is_file():
            return None, HTTPStatus.NOT_FOUND
        if not is_within(target, base.resolve()):
            # 防止 library/ 内的符号链接 (junction 等) 指向外部
            return None, HTTPStatus.FORBIDDEN
        return target, HTTPStatus.OK

    def route_web_file(self, rel: str, head_only: bool) -> None:
        target, status = self.resolve_static(WEB_DIR, rel)
        if target is None:
            msg = "禁止访问该路径" if status == HTTPStatus.FORBIDDEN else "未找到资源"
            self.send_error_json(status, msg, head_only)
            return
        self.send_file(target, head_only)

    def route_data_file(self, rel: str, head_only: bool) -> None:
        target, status = self.resolve_static(DATA_DIR, rel)
        if target is None:
            msg = "禁止访问该路径" if status == HTTPStatus.FORBIDDEN else "未找到数据文件"
            self.send_error_json(status, msg, head_only)
            return
        if target.suffix.lower() == ".json":
            ctype = JSON_CONTENT_TYPE
        else:
            ctype = guess_content_type(target)
        self.send_file(target, head_only, ctype)

    def route_library_file(self, rel: str, query: dict, head_only: bool) -> None:
        target, status = self.resolve_static(LIBRARY_DIR, rel)
        if target is None:
            msg = "禁止访问该路径" if status == HTTPStatus.FORBIDDEN else "未找到文件"
            self.send_error_json(status, msg, head_only)
            return

        ext = target.suffix.lower()
        ctype = EXT_CONTENT_TYPES.get(ext) or guess_content_type(target)
        headers = []
        if ext == ".ai" and query_flag(query, "as_pdf"):
            # 多数 .ai 文件本质是 PDF 容器, 可直接内嵌显示
            ctype = PDF_CONTENT_TYPE
            headers.append(("Content-Disposition", "inline"))
        if query_flag(query, "download"):
            headers = [h for h in headers if h[0] != "Content-Disposition"]
            headers.append(("Content-Disposition", content_disposition("attachment", target.name)))
        self.send_file(target, head_only, ctype, headers)

    def route_trash_file(self, rel: str, query: dict, head_only: bool) -> None:
        target, status = self.resolve_static(TRASH_DIR, rel)
        if target is None:
            msg = "禁止访问该路径" if status == HTTPStatus.FORBIDDEN else "垃圾桶文件不存在"
            self.send_error_json(status, msg, head_only)
            return
        ext = target.suffix.lower()
        ctype = EXT_CONTENT_TYPES.get(ext) or guess_content_type(target)
        headers = []
        if ext == ".ai" and query_flag(query, "as_pdf"):
            ctype = PDF_CONTENT_TYPE
            headers.append(("Content-Disposition", "inline"))
        if query_flag(query, "download"):
            headers = [h for h in headers if h[0] != "Content-Disposition"]
            headers.append(("Content-Disposition", content_disposition("attachment", target.name)))
        self.send_file(target, head_only, ctype, headers)

    def api_catalog(self, head_only: bool) -> None:
        items, report, overrides = [], {}, {}
        try:
            items = json.loads(CATALOG_FILE.read_text(encoding="utf-8-sig"))
        except FileNotFoundError:
            print("[warn] 未找到 data/catalog.json")
        except (OSError, json.JSONDecodeError) as exc:
            self.send_error_json(HTTPStatus.INTERNAL_SERVER_ERROR, "catalog.json 读取失败: %s" % exc, head_only)
            return
        try:
            report = json.loads(REPORT_FILE.read_text(encoding="utf-8-sig"))
        except FileNotFoundError:
            print("[warn] 未找到 data/copy_report.json")
        except (OSError, json.JSONDecodeError) as exc:
            print("[warn] copy_report.json 读取失败, 返回空对象: %s" % exc)
        overrides = load_overrides()
        disk_cats = []
        if LIBRARY_DIR.is_dir():
            disk_cats = sorted(p.name for p in LIBRARY_DIR.iterdir() if p.is_dir())
        self.send_json(
            HTTPStatus.OK,
            {"items": items, "report": report, "overrides": overrides, "categories": disk_cats},
            head_only,
        )

    def api_preview(self, tail: str, query: dict, head_only: bool) -> None:
        """为 .ai 文件按需渲染并缓存透明底 PNG 预览图（支持 ?size=hd）。"""
        item_id = tail[:-4] if tail.lower().endswith(".png") else tail
        item_id = item_id.strip()
        if not item_id:
            self.send_error_json(HTTPStatus.BAD_REQUEST, "缺少素材 id", head_only)
            return
        item = get_catalog_item(item_id)
        if not item:
            self.send_error_json(HTTPStatus.NOT_FOUND, "未找到素材", head_only)
            return

        rel = str(item.get("trashPath") if item.get("trashed") else item.get("relPath") or "").replace("\\", "/")
        if rel.lower().startswith("_trash/"):
            src_abs = (TRASH_DIR / rel[len("_trash/"):]).resolve()
            if not is_within(src_abs, TRASH_DIR.resolve()):
                self.send_error_json(HTTPStatus.FORBIDDEN, "非法路径", head_only)
                return
        else:
            sub = rel[len("library/"):] if rel.lower().startswith("library/") else rel
            src_abs = (LIBRARY_DIR / sub).resolve()
            if not is_within(src_abs, LIBRARY_DIR.resolve()):
                self.send_error_json(HTTPStatus.FORBIDDEN, "非法路径", head_only)
                return

        if not src_abs.is_file():
            self.send_error_json(HTTPStatus.NOT_FOUND, "物理文件不存在", head_only)
            return

        is_hd = (query.get("size") or [""])[0].lower() == "hd"
        raw_orig = (query.get("raw") or [""])[0] == "1"
        max_dim = 1400 if is_hd else 420
        key = str(item.get("hash") or item_id)

        color_cfg = None
        cfg_suffix = ""
        if not raw_orig:
            ov = load_overrides().get(item_id)
            if isinstance(ov, dict) and isinstance(ov.get("colorConfig"), dict):
                c = ov["colorConfig"]
                if c.get("mode") in ("solid", "gradient"):
                    color_cfg = c
                    sig = json.dumps(c, sort_keys=True, separators=(",", ":")).encode("utf-8")
                    cfg_suffix = "_" + hashlib.sha1(sig).hexdigest()[:8]

        cache_path = PREVIEW_CACHE_DIR / f"{key}_{'hd' if is_hd else 'thumb'}{cfg_suffix}.png"

        if not cache_path.is_file():
            if not render_ai_preview_png(src_abs, cache_path, max_dim, color_cfg=color_cfg):
                self.send_error_json(HTTPStatus.UNPROCESSABLE_ENTITY, "无法渲染该文件预览", head_only)
                return

        self.send_file(cache_path, head_only, "image/png", [("Cache-Control", "public, max-age=86400")])

    def api_save_override(self) -> None:
        payload, err = parse_json_body(self)
        if err:
            self.send_error_json(HTTPStatus.BAD_REQUEST, err)
            return
        raw_id = payload.get("id")
        item_id = raw_id.strip() if isinstance(raw_id, str) else ""
        if not item_id:
            self.send_error_json(HTTPStatus.BAD_REQUEST, "缺少 id")
            return

        incoming = {}
        if "starred" in payload:
            if not isinstance(payload["starred"], bool):
                self.send_error_json(HTTPStatus.BAD_REQUEST, "starred 必须是布尔值")
                return
            incoming["starred"] = payload["starred"]
        if "customTags" in payload:
            tags = payload["customTags"]
            if not isinstance(tags, list) or not all(isinstance(t, str) for t in tags):
                self.send_error_json(HTTPStatus.BAD_REQUEST, "customTags 必须是字符串数组")
                return
            seen, clean = set(), []
            for tag in tags:
                tag = tag.strip()
                if tag and tag not in seen:
                    seen.add(tag)
                    clean.append(tag)
            incoming["customTags"] = clean
        if "note" in payload:
            if not isinstance(payload["note"], str):
                self.send_error_json(HTTPStatus.BAD_REQUEST, "note 必须是字符串")
                return
            incoming["note"] = payload["note"]
        if not incoming:
            self.send_error_json(HTTPStatus.BAD_REQUEST, "没有可保存的字段 (starred / customTags / note)")
            return

        with _OVERRIDES_LOCK:
            data = load_overrides()
            current = data.get(item_id)
            merged = dict(current) if isinstance(current, dict) else {}
            merged.update(incoming)
            data[item_id] = merged
            try:
                save_overrides(data)
            except OSError as exc:
                self.send_error_json(HTTPStatus.INTERNAL_SERVER_ERROR, "写入 overrides.json 失败: %s" % exc)
                return
        self.send_json(HTTPStatus.OK, {"ok": True, "override": merged})

    def api_convert_ai_to_svg(self) -> None:
        """将工作区中的 .ai 文件转为纯矢量 .svg 加入同分类；若 keepAi=false 则将原 .ai 移入 _trash/。"""
        payload, err = parse_json_body(self)
        if err:
            self.send_error_json(HTTPStatus.BAD_REQUEST, err)
            return
        raw_id = payload.get("id")
        item_id = raw_id.strip() if isinstance(raw_id, str) else ""
        if not item_id:
            self.send_error_json(HTTPStatus.BAD_REQUEST, "缺少 id")
            return
        keep_ai = bool(payload.get("keepAi", True))

        with _CATALOG_LOCK:
            try:
                items = json.loads(CATALOG_FILE.read_text(encoding="utf-8-sig"))
            except (OSError, json.JSONDecodeError) as exc:
                self.send_error_json(HTTPStatus.INTERNAL_SERVER_ERROR, "读取 catalog.json 失败: %s" % exc)
                return

            target_idx = -1
            max_num = 0
            for i, it in enumerate(items):
                if not isinstance(it, dict):
                    continue
                iid = str(it.get("id") or "")
                m = re.search(r"(\d+)$", iid)
                if m:
                    max_num = max(max_num, int(m.group(1)))
                if iid == item_id:
                    target_idx = i

            if target_idx < 0:
                self.send_error_json(HTTPStatus.NOT_FOUND, "未找到素材: %s" % item_id)
                return

            ai_item = dict(items[target_idx])
            if str(ai_item.get("ext") or "").lower() != "ai":
                self.send_error_json(HTTPStatus.BAD_REQUEST, "仅支持转换 .ai 文件")
                return
            if ai_item.get("trashed"):
                self.send_error_json(HTTPStatus.BAD_REQUEST, "请先从垃圾桶还原后再转换")
                return

            old_rel = str(ai_item.get("relPath") or "").replace("\\", "/")
            old_sub = old_rel[len("library/"):] if old_rel.lower().startswith("library/") else old_rel
            lib_root = LIBRARY_DIR.resolve()
            ai_abs = (LIBRARY_DIR / old_sub).resolve()
            if not is_within(ai_abs, lib_root) or not ai_abs.is_file():
                self.send_error_json(HTTPStatus.NOT_FOUND, "工作区 AI 文件不存在")
                return

            try:
                svg_text, view_box, w_str, h_str, path_count = convert_ai_to_svg_text(ai_abs)
            except Exception as exc:
                self.send_error_json(HTTPStatus.UNPROCESSABLE_ENTITY, str(exc))
                return

            cat = str(ai_item.get("category") or "10-其他与待整理")
            base_name = str(ai_item.get("name") or ai_abs.stem)
            dest_dir = (LIBRARY_DIR / cat).resolve()
            dest_dir.mkdir(parents=True, exist_ok=True)
            svg_name = f"{base_name}.svg"
            svg_abs = (dest_dir / svg_name).resolve()
            seq = 2
            while svg_abs.exists():
                svg_name = f"{base_name}_{seq}.svg"
                svg_abs = (dest_dir / svg_name).resolve()
                seq += 1

            try:
                tmp = svg_abs.with_suffix(".svg.tmp")
                tmp.write_text(svg_text, encoding="utf-8")
                os.replace(tmp, svg_abs)
            except OSError as exc:
                self.send_error_json(HTTPStatus.INTERNAL_SERVER_ERROR, "写入 SVG 文件失败: %s" % exc)
                return

            svg_bytes = svg_abs.read_bytes()
            new_id = f"ARK-{max_num + 1:04d}"
            svg_tags = [t for t in (ai_item.get("tags") or []) if str(t).upper() != "AI"]
            if "SVG" not in svg_tags:
                svg_tags.insert(0, "SVG")
            if "AI转SVG" not in svg_tags:
                svg_tags.append("AI转SVG")

            new_svg_item = {
                "id": new_id,
                "name": svg_abs.stem,
                "fileName": svg_abs.name,
                "ext": "svg",
                "category": cat,
                "author": str(ai_item.get("author") or ""),
                "description": str(ai_item.get("description") or ""),
                "license": str(ai_item.get("license") or "非商用同人授权"),
                "sourceUrl": str(ai_item.get("sourceUrl") or ""),
                "tags": svg_tags,
                "size": len(svg_bytes),
                "hash": hashlib.sha256(svg_bytes).hexdigest()[:12],
                "relPath": f"library/{cat}/{svg_abs.name}",
                "viewBox": view_box,
                "width": w_str,
                "height": h_str,
            }
            items.insert(target_idx + 1, new_svg_item)

            if not keep_ai:
                TRASH_DIR.mkdir(parents=True, exist_ok=True)
                trash_name = f"{item_id}__{ai_abs.name}"
                trash_abs = (TRASH_DIR / trash_name).resolve()
                if trash_abs.exists():
                    trash_name = f"{item_id}__{int(time.time())}__{ai_abs.name}"
                    trash_abs = (TRASH_DIR / trash_name).resolve()
                try:
                    shutil.move(str(ai_abs), str(trash_abs))
                    ai_item["trashed"] = True
                    ai_item["trashPath"] = f"_trash/{trash_name}"
                    ai_item["trashedAt"] = time.strftime("%Y-%m-%d %H:%M:%S")
                    items[target_idx] = ai_item
                except OSError as exc:
                    self.send_error_json(HTTPStatus.INTERNAL_SERVER_ERROR, "SVG 已生成，但移入垃圾桶失败: %s" % exc)
                    return

            try:
                save_catalog_atomic(items)
            except OSError as exc:
                self.send_error_json(HTTPStatus.INTERNAL_SERVER_ERROR, "更新 catalog.json 失败: %s" % exc)
                return

        self.send_json(HTTPStatus.OK, {
            "ok": True,
            "svgItem": new_svg_item,
            "aiItem": ai_item,
            "pathCount": path_count,
            "keepAi": keep_ai,
        })

    def api_upload_files(self) -> None:
        """上传一个或多个 SVG/AI/EPS 文件到工作区 library/<category>/ 并写入 catalog.json。"""
        payload, err = parse_json_body(self)
        if err:
            self.send_error_json(HTTPStatus.BAD_REQUEST, err)
            return

        raw_cat = payload.get("category")
        files = payload.get("files")
        if not isinstance(raw_cat, str) or not isinstance(files, list) or not files:
            self.send_error_json(HTTPStatus.BAD_REQUEST, "需要 category 和非空的 files 数组")
            return

        try:
            cat = validate_segment(raw_cat, "分类名称", is_dir=True)
        except ValueError as exc:
            self.send_error_json(HTTPStatus.BAD_REQUEST, str(exc))
            return

        allowed_exts = {".svg", ".ai", ".eps"}
        created_items = []
        errors = []

        with _CATALOG_LOCK:
            try:
                items = json.loads(CATALOG_FILE.read_text(encoding="utf-8-sig"))
            except (OSError, json.JSONDecodeError) as exc:
                self.send_error_json(HTTPStatus.INTERNAL_SERVER_ERROR, "读取 catalog.json 失败: %s" % exc)
                return

            max_num = 0
            for it in items:
                if isinstance(it, dict):
                    m = re.search(r"(\d+)$", str(it.get("id") or ""))
                    if m:
                        max_num = max(max_num, int(m.group(1)))

            lib_root = LIBRARY_DIR.resolve()
            dest_dir = (LIBRARY_DIR / cat).resolve()
            if not is_within(dest_dir, lib_root):
                self.send_error_json(HTTPStatus.FORBIDDEN, "目标分类目录非法")
                return
            dest_dir.mkdir(parents=True, exist_ok=True)

            for f in files:
                if not isinstance(f, dict):
                    continue
                raw_name = str(f.get("fileName") or "").strip()
                b64_data = f.get("contentBase64")
                if not raw_name or not isinstance(b64_data, str):
                    errors.append(f"{raw_name or '未知文件'}: 缺少文件名或内容")
                    continue
                ext = Path(raw_name).suffix.lower()
                if ext not in allowed_exts:
                    errors.append(f"{raw_name}: 仅支持 .svg / .ai / .eps")
                    continue
                stem = Path(raw_name).stem
                safe_stem = INVALID_WIN_NAME_RE.sub("_", stem).strip(" .") or "untitled"
                if safe_stem.upper().split(".")[0] in WIN_RESERVED_NAMES:
                    safe_stem = "_" + safe_stem

                try:
                    raw_bytes = base64.b64decode(b64_data)
                except Exception:
                    errors.append(f"{raw_name}: Base64 解码失败")
                    continue

                dest_abs = (dest_dir / f"{safe_stem}{ext}").resolve()
                seq = 2
                while dest_abs.exists():
                    dest_abs = (dest_dir / f"{safe_stem}_{seq}{ext}").resolve()
                    seq += 1

                try:
                    tmp = dest_abs.with_suffix(ext + ".tmp")
                    tmp.write_bytes(raw_bytes)
                    os.replace(tmp, dest_abs)
                except OSError as exc:
                    errors.append(f"{raw_name}: 写入失败 ({exc})")
                    continue

                vb, w_str, h_str = "", "", ""
                if ext == ".svg":
                    head = raw_bytes[:2500].decode("utf-8", errors="ignore")
                    m_vb = re.search(r'viewBox\s*=\s*["\']([^"\']+)["\']', head)
                    m_w = re.search(r'<svg[^>]*\bwidth\s*=\s*["\']([^"\']+)["\']', head)
                    m_h = re.search(r'<svg[^>]*\bheight\s*=\s*["\']([^"\']+)["\']', head)
                    if m_vb:
                        vb = m_vb.group(1).strip()
                    if m_w:
                        w_str = m_w.group(1).strip()
                    if m_h:
                        h_str = m_h.group(1).strip()

                max_num += 1
                new_item = {
                    "id": f"ARK-{max_num:04d}",
                    "name": dest_abs.stem,
                    "fileName": dest_abs.name,
                    "ext": ext.lstrip("."),
                    "category": cat,
                    "author": str(payload.get("author") or "").strip(),
                    "description": str(payload.get("description") or "").strip(),
                    "license": str(payload.get("license") or "非商用同人授权").strip(),
                    "sourceUrl": str(payload.get("sourceUrl") or "").strip(),
                    "tags": [ext.lstrip(".").upper(), "手动上传"],
                    "size": len(raw_bytes),
                    "hash": hashlib.sha256(raw_bytes).hexdigest()[:12],
                    "relPath": f"library/{cat}/{dest_abs.name}",
                    "viewBox": vb,
                    "width": w_str,
                    "height": h_str,
                }
                items.insert(0, new_item)
                created_items.append(new_item)

            if created_items:
                try:
                    save_catalog_atomic(items)
                except OSError as exc:
                    self.send_error_json(HTTPStatus.INTERNAL_SERVER_ERROR, "写入 catalog.json 失败: %s" % exc)
                    return

        self.send_json(HTTPStatus.OK, {"ok": True, "items": created_items, "errors": errors})

    def api_create_category(self) -> None:
        """在 library/ 下新建一个分类目录。"""
        payload, err = parse_json_body(self)
        if err:
            self.send_error_json(HTTPStatus.BAD_REQUEST, err)
            return
        raw_name = payload.get("name")
        if not isinstance(raw_name, str):
            self.send_error_json(HTTPStatus.BAD_REQUEST, "需要分类名称 name")
            return
        try:
            cat = validate_segment(raw_name, "分类名称", is_dir=True)
        except ValueError as exc:
            self.send_error_json(HTTPStatus.BAD_REQUEST, str(exc))
            return
        dest_dir = (LIBRARY_DIR / cat).resolve()
        if not is_within(dest_dir, LIBRARY_DIR.resolve()):
            self.send_error_json(HTTPStatus.FORBIDDEN, "分类目录路径非法")
            return
        try:
            dest_dir.mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            self.send_error_json(HTTPStatus.INTERNAL_SERVER_ERROR, "创建分类目录失败: %s" % exc)
            return
        self.send_json(HTTPStatus.OK, {"ok": True, "category": cat})

    def api_save_ai_color(self) -> None:
        """保存或清除 .ai 素材的颜色/渐变覆盖配置（持久化到 data/overrides.json，不改动原 .ai 文件）。"""
        payload, err = parse_json_body(self)
        if err:
            self.send_error_json(HTTPStatus.BAD_REQUEST, err)
            return
        raw_id = payload.get("id")
        item_id = raw_id.strip() if isinstance(raw_id, str) else ""
        if not item_id:
            self.send_error_json(HTTPStatus.BAD_REQUEST, "缺少 id")
            return

        restore_orig = bool(payload.get("restoreOriginal"))
        cfg = payload.get("colorConfig")
        if not restore_orig:
            if not isinstance(cfg, dict) or cfg.get("mode") not in ("solid", "gradient"):
                self.send_error_json(HTTPStatus.BAD_REQUEST, "无效的 colorConfig")
                return
            clean_cfg = {
                "mode": cfg["mode"],
                "solid": str(cfg.get("solid") or "#000000"),
                "gradStart": str(cfg.get("gradStart") or "#F5B700"),
                "gradEnd": str(cfg.get("gradEnd") or "#F97316"),
                "gradAngle": int(cfg.get("gradAngle") or 135),
                "removeWhiteBg": bool(cfg.get("removeWhiteBg")),
            }
        else:
            clean_cfg = None

        with _OVERRIDES_LOCK:
            data = load_overrides()
            current = data.get(item_id)
            merged = dict(current) if isinstance(current, dict) else {}
            if clean_cfg is None:
                merged.pop("colorConfig", None)
            else:
                merged["colorConfig"] = clean_cfg
            data[item_id] = merged
            try:
                save_overrides(data)
            except OSError as exc:
                self.send_error_json(HTTPStatus.INTERNAL_SERVER_ERROR, "写入 overrides.json 失败: %s" % exc)
                return

        self.send_json(HTTPStatus.OK, {"ok": True, "override": merged})

    def api_update_item(self) -> None:
        """修改素材名称与所属分类，并自动同步重命名/移动工作区 library/ 内的物理文件。"""
        payload, err = parse_json_body(self)
        if err:
            self.send_error_json(HTTPStatus.BAD_REQUEST, err)
            return

        raw_id = payload.get("id")
        item_id = raw_id.strip() if isinstance(raw_id, str) else ""
        if not item_id:
            self.send_error_json(HTTPStatus.BAD_REQUEST, "缺少 id")
            return

        new_name_raw = payload.get("name")
        new_cat_raw = payload.get("category")
        if not isinstance(new_name_raw, str) or not isinstance(new_cat_raw, str):
            self.send_error_json(HTTPStatus.BAD_REQUEST, "需要字符串类型的 name 与 category")
            return

        try:
            new_name = validate_segment(new_name_raw, "文件名称", is_dir=False)
            new_cat = validate_segment(new_cat_raw, "分类名称", is_dir=True)
        except ValueError as exc:
            self.send_error_json(HTTPStatus.BAD_REQUEST, str(exc))
            return

        with _CATALOG_LOCK:
            try:
                items = json.loads(CATALOG_FILE.read_text(encoding="utf-8-sig"))
            except (OSError, json.JSONDecodeError) as exc:
                self.send_error_json(HTTPStatus.INTERNAL_SERVER_ERROR, "读取 catalog.json 失败: %s" % exc)
                return

            target_idx = -1
            for i, it in enumerate(items):
                if isinstance(it, dict) and it.get("id") == item_id:
                    target_idx = i
                    break
            if target_idx < 0:
                self.send_error_json(HTTPStatus.NOT_FOUND, "未找到素材: %s" % item_id)
                return

            item = dict(items[target_idx])
            ext = str(item.get("ext") or "").lstrip(".").lower()
            if not ext:
                ext = Path(str(item.get("fileName") or "")).suffix.lstrip(".").lower()
            new_file_name = f"{new_name}.{ext}" if ext else new_name

            old_rel = str(item.get("relPath") or "").replace("\\", "/")
            old_sub = old_rel[len("library/"):] if old_rel.lower().startswith("library/") else old_rel
            lib_root = LIBRARY_DIR.resolve()
            old_abs = (LIBRARY_DIR / old_sub).resolve()
            new_dir = (LIBRARY_DIR / new_cat).resolve()
            new_abs = (new_dir / new_file_name).resolve()

            if not is_within(old_abs, lib_root) or not is_within(new_abs, lib_root):
                self.send_error_json(HTTPStatus.FORBIDDEN, "目标路径超出 library 目录范围")
                return
            if not old_abs.exists():
                self.send_error_json(HTTPStatus.NOT_FOUND, "工作区物理文件不存在: %s" % old_rel)
                return

            same_exact = str(old_abs) == str(new_abs)
            same_case_insensitive = os.path.normcase(str(old_abs)) == os.path.normcase(str(new_abs))

            if not same_exact:
                if new_abs.exists() and not same_case_insensitive:
                    self.send_error_json(
                        HTTPStatus.CONFLICT,
                        f"分类「{new_cat}」下已存在同名文件：{new_file_name}",
                    )
                    return
                try:
                    new_dir.mkdir(parents=True, exist_ok=True)
                    if same_case_insensitive:
                        # Windows 仅大小写变更时，通过临时文件中转
                        tmp_abs = old_abs.with_name(f".__rename_tmp_{int(time.time() * 1000)}_{old_abs.name}")
                        os.rename(old_abs, tmp_abs)
                        os.rename(tmp_abs, new_abs)
                    else:
                        shutil.move(str(old_abs), str(new_abs))
                except OSError as exc:
                    self.send_error_json(HTTPStatus.INTERNAL_SERVER_ERROR, "同步文件失败: %s" % exc)
                    return

            item["name"] = new_name
            item["fileName"] = new_file_name
            item["category"] = new_cat
            item["relPath"] = f"library/{new_cat}/{new_file_name}"
            if isinstance(payload.get("author"), str):
                item["author"] = payload["author"].strip()
            if isinstance(payload.get("description"), str):
                item["description"] = payload["description"].strip()
            if isinstance(payload.get("license"), str):
                item["license"] = payload["license"].strip()
            if isinstance(payload.get("sourceUrl"), str):
                item["sourceUrl"] = payload["sourceUrl"].strip()
            items[target_idx] = item

            try:
                save_catalog_atomic(items)
            except OSError as exc:
                self.send_error_json(HTTPStatus.INTERNAL_SERVER_ERROR, "写入 catalog.json 失败: %s" % exc)
                return

        self.send_json(HTTPStatus.OK, {"ok": True, "item": item})

    def api_batch_update_meta(self) -> None:
        """批量修改素材的署名作者、简介、授权说明与出处链接，一次原子写回 catalog.json。"""
        payload, err = parse_json_body(self)
        if err:
            self.send_error_json(HTTPStatus.BAD_REQUEST, err)
            return

        allowed_fields = ("author", "description", "license", "sourceUrl")
        per_item_updates = {}

        if isinstance(payload.get("entries"), list):
            for ent in payload["entries"]:
                if not isinstance(ent, dict):
                    continue
                iid = str(ent.get("id") or "").strip()
                if not iid:
                    continue
                patch = {}
                for k in allowed_fields:
                    if isinstance(ent.get(k), str):
                        patch[k] = ent[k].strip()
                if patch:
                    per_item_updates[iid] = patch
        else:
            raw_ids = payload.get("ids")
            raw_fields = payload.get("fields")
            if not isinstance(raw_ids, list) or not raw_ids:
                self.send_error_json(HTTPStatus.BAD_REQUEST, "需要非空的 ids 数组或 entries 列表")
                return
            if not isinstance(raw_fields, dict):
                self.send_error_json(HTTPStatus.BAD_REQUEST, "需要 fields 对象")
                return
            patch = {}
            for k in allowed_fields:
                if isinstance(raw_fields.get(k), str):
                    patch[k] = raw_fields[k].strip()
            if not patch:
                self.send_error_json(HTTPStatus.BAD_REQUEST, "至少需要提供一个可更新的字段 (author / description / license / sourceUrl)")
                return
            for raw_id in raw_ids:
                iid = str(raw_id or "").strip()
                if iid:
                    per_item_updates[iid] = patch

        if not per_item_updates:
            self.send_error_json(HTTPStatus.BAD_REQUEST, "没有可更新的素材条目")
            return

        updated_items = []
        with _CATALOG_LOCK:
            try:
                items = json.loads(CATALOG_FILE.read_text(encoding="utf-8-sig"))
            except (OSError, json.JSONDecodeError) as exc:
                self.send_error_json(HTTPStatus.INTERNAL_SERVER_ERROR, "读取 catalog.json 失败: %s" % exc)
                return

            for i, it in enumerate(items):
                if not isinstance(it, dict):
                    continue
                iid = str(it.get("id") or "")
                patch = per_item_updates.get(iid)
                if not patch:
                    continue
                item = dict(it)
                for k, v in patch.items():
                    item[k] = v
                items[i] = item
                updated_items.append(item)

            if updated_items:
                try:
                    save_catalog_atomic(items)
                except OSError as exc:
                    self.send_error_json(HTTPStatus.INTERNAL_SERVER_ERROR, "写入 catalog.json 失败: %s" % exc)
                    return

        self.send_json(HTTPStatus.OK, {
            "ok": True,
            "updatedCount": len(updated_items),
            "items": updated_items,
        })

    def api_save_svg(self) -> None:
        """保存编辑后的 SVG 颜色/渐变到工作区 library/ 文件（首次保存自动备份原文件到 cache/orig_svg/）。"""
        payload, err = parse_json_body(self)
        if err:
            self.send_error_json(HTTPStatus.BAD_REQUEST, err)
            return

        raw_id = payload.get("id")
        item_id = raw_id.strip() if isinstance(raw_id, str) else ""
        if not item_id:
            self.send_error_json(HTTPStatus.BAD_REQUEST, "缺少 id")
            return

        restore_orig = bool(payload.get("restoreOriginal"))
        svg_content = payload.get("svgContent")
        if not restore_orig:
            if not isinstance(svg_content, str) or "<svg" not in svg_content.lower():
                self.send_error_json(HTTPStatus.BAD_REQUEST, "无效的 SVG 内容")
                return

        with _CATALOG_LOCK:
            try:
                items = json.loads(CATALOG_FILE.read_text(encoding="utf-8-sig"))
            except (OSError, json.JSONDecodeError) as exc:
                self.send_error_json(HTTPStatus.INTERNAL_SERVER_ERROR, "读取 catalog.json 失败: %s" % exc)
                return

            target_idx = -1
            for i, it in enumerate(items):
                if isinstance(it, dict) and it.get("id") == item_id:
                    target_idx = i
                    break
            if target_idx < 0:
                self.send_error_json(HTTPStatus.NOT_FOUND, "未找到素材: %s" % item_id)
                return

            item = dict(items[target_idx])
            if str(item.get("ext") or "").lower() != "svg":
                self.send_error_json(HTTPStatus.BAD_REQUEST, "仅支持编辑 SVG 文件")
                return
            if item.get("trashed"):
                self.send_error_json(HTTPStatus.BAD_REQUEST, "请先从垃圾桶还原后再编辑颜色")
                return

            rel = str(item.get("relPath") or "").replace("\\", "/")
            sub = rel[len("library/"):] if rel.lower().startswith("library/") else rel
            target_abs = (LIBRARY_DIR / sub).resolve()
            if not is_within(target_abs, LIBRARY_DIR.resolve()):
                self.send_error_json(HTTPStatus.FORBIDDEN, "文件路径超出 library 目录范围")
                return
            if not target_abs.is_file():
                self.send_error_json(HTTPStatus.NOT_FOUND, "工作区 SVG 文件不存在")
                return

            ORIG_SVG_BACKUP_DIR.mkdir(parents=True, exist_ok=True)
            backup_abs = ORIG_SVG_BACKUP_DIR / f"{item_id}.svg"

            try:
                if restore_orig:
                    if not backup_abs.is_file():
                        self.send_error_json(HTTPStatus.NOT_FOUND, "没有找到原始颜色备份")
                        return
                    orig_bytes = backup_abs.read_bytes()
                    tmp = target_abs.with_suffix(".svg.tmp")
                    tmp.write_bytes(orig_bytes)
                    os.replace(tmp, target_abs)
                else:
                    if not backup_abs.is_file():
                        shutil.copy2(str(target_abs), str(backup_abs))
                    tmp = target_abs.with_suffix(".svg.tmp")
                    tmp.write_text(svg_content, encoding="utf-8")
                    os.replace(tmp, target_abs)
            except OSError as exc:
                self.send_error_json(HTTPStatus.INTERNAL_SERVER_ERROR, "写入 SVG 文件失败: %s" % exc)
                return

            item["size"] = target_abs.stat().st_size
            item["hasColorBackup"] = backup_abs.is_file()
            items[target_idx] = item
            try:
                save_catalog_atomic(items)
            except OSError as exc:
                self.send_error_json(HTTPStatus.INTERNAL_SERVER_ERROR, "更新 catalog.json 失败: %s" % exc)
                return

        self.send_json(HTTPStatus.OK, {"ok": True, "item": item})

    def api_trash_item(self) -> None:
        """软删除：将工作区 library/ 中的文件移入工作区 _trash/ 目录，不真正删除，也不动源文件。"""
        payload, err = parse_json_body(self)
        if err:
            self.send_error_json(HTTPStatus.BAD_REQUEST, err)
            return
        raw_id = payload.get("id")
        item_id = raw_id.strip() if isinstance(raw_id, str) else ""
        if not item_id:
            self.send_error_json(HTTPStatus.BAD_REQUEST, "缺少 id")
            return

        with _CATALOG_LOCK:
            try:
                items = json.loads(CATALOG_FILE.read_text(encoding="utf-8-sig"))
            except (OSError, json.JSONDecodeError) as exc:
                self.send_error_json(HTTPStatus.INTERNAL_SERVER_ERROR, "读取 catalog.json 失败: %s" % exc)
                return

            target_idx = -1
            for i, it in enumerate(items):
                if isinstance(it, dict) and it.get("id") == item_id:
                    target_idx = i
                    break
            if target_idx < 0:
                self.send_error_json(HTTPStatus.NOT_FOUND, "未找到素材: %s" % item_id)
                return

            item = dict(items[target_idx])
            if item.get("trashed"):
                self.send_json(HTTPStatus.OK, {"ok": True, "item": item})
                return

            old_rel = str(item.get("relPath") or "").replace("\\", "/")
            old_sub = old_rel[len("library/"):] if old_rel.lower().startswith("library/") else old_rel
            lib_root = LIBRARY_DIR.resolve()
            old_abs = (LIBRARY_DIR / old_sub).resolve()
            if not is_within(old_abs, lib_root):
                self.send_error_json(HTTPStatus.FORBIDDEN, "文件路径超出 library 目录范围")
                return
            if not old_abs.exists():
                self.send_error_json(HTTPStatus.NOT_FOUND, "工作区物理文件不存在: %s" % old_rel)
                return

            TRASH_DIR.mkdir(parents=True, exist_ok=True)
            trash_name = f"{item_id}__{old_abs.name}"
            trash_abs = (TRASH_DIR / trash_name).resolve()
            if trash_abs.exists():
                trash_name = f"{item_id}__{int(time.time())}__{old_abs.name}"
                trash_abs = (TRASH_DIR / trash_name).resolve()

            try:
                shutil.move(str(old_abs), str(trash_abs))
            except OSError as exc:
                self.send_error_json(HTTPStatus.INTERNAL_SERVER_ERROR, "移入垃圾桶失败: %s" % exc)
                return

            item["trashed"] = True
            item["trashPath"] = f"_trash/{trash_name}"
            item["trashedAt"] = time.strftime("%Y-%m-%d %H:%M:%S")
            items[target_idx] = item

            try:
                save_catalog_atomic(items)
            except OSError as exc:
                self.send_error_json(HTTPStatus.INTERNAL_SERVER_ERROR, "写入 catalog.json 失败: %s" % exc)
                return

        self.send_json(HTTPStatus.OK, {"ok": True, "item": item})

    def api_restore_item(self) -> None:
        """从工作区 _trash/ 还原单个或全部素材到原分类目录。"""
        payload, err = parse_json_body(self)
        if err:
            self.send_error_json(HTTPStatus.BAD_REQUEST, err)
            return

        restore_all = bool(payload.get("all"))
        raw_id = payload.get("id")
        item_id = raw_id.strip() if isinstance(raw_id, str) else ""
        if not restore_all and not item_id:
            self.send_error_json(HTTPStatus.BAD_REQUEST, "需要 id 或 all=true")
            return

        with _CATALOG_LOCK:
            try:
                items = json.loads(CATALOG_FILE.read_text(encoding="utf-8-sig"))
            except (OSError, json.JSONDecodeError) as exc:
                self.send_error_json(HTTPStatus.INTERNAL_SERVER_ERROR, "读取 catalog.json 失败: %s" % exc)
                return

            indices = []
            for i, it in enumerate(items):
                if not isinstance(it, dict) or not it.get("trashed"):
                    continue
                if restore_all or it.get("id") == item_id:
                    indices.append(i)

            if not indices:
                self.send_error_json(HTTPStatus.NOT_FOUND, "垃圾桶中未找到对应素材")
                return

            restored_items = []
            trash_root = TRASH_DIR.resolve()
            lib_root = LIBRARY_DIR.resolve()

            for idx in indices:
                item = dict(items[idx])
                t_rel = str(item.get("trashPath") or "").replace("\\", "/")
                t_sub = t_rel[len("_trash/"):] if t_rel.lower().startswith("_trash/") else t_rel
                t_abs = (TRASH_DIR / t_sub).resolve()

                cat = str(item.get("category") or "10-其他与待整理")
                fname = str(item.get("fileName") or t_abs.name)
                dest_dir = (LIBRARY_DIR / cat).resolve()
                dest_abs = (dest_dir / fname).resolve()

                if not is_within(t_abs, trash_root) or not is_within(dest_abs, lib_root):
                    continue
                if t_abs.exists():
                    dest_dir.mkdir(parents=True, exist_ok=True)
                    if dest_abs.exists():
                        stem = dest_abs.stem
                        suf = dest_abs.suffix
                        seq = 1
                        while True:
                            cand = dest_dir / f"{stem}_restored{seq}{suf}"
                            if not cand.exists():
                                dest_abs = cand
                                fname = cand.name
                                item["name"] = cand.stem
                                item["fileName"] = fname
                                break
                            seq += 1
                    shutil.move(str(t_abs), str(dest_abs))

                item["relPath"] = f"library/{cat}/{fname}"
                item.pop("trashed", None)
                item.pop("trashPath", None)
                item.pop("trashedAt", None)
                items[idx] = item
                restored_items.append(item)

            try:
                save_catalog_atomic(items)
            except OSError as exc:
                self.send_error_json(HTTPStatus.INTERNAL_SERVER_ERROR, "写入 catalog.json 失败: %s" % exc)
                return

        if restore_all:
            self.send_json(HTTPStatus.OK, {"ok": True, "restoredCount": len(restored_items), "items": restored_items})
        else:
            self.send_json(HTTPStatus.OK, {"ok": True, "item": restored_items[0]})

    def api_reveal(self) -> None:
        payload, err = parse_json_body(self)
        if err:
            self.send_error_json(HTTPStatus.BAD_REQUEST, err)
            return

        rel_path = payload.get("relPath")
        abs_path = payload.get("absPath")
        target = None

        if isinstance(rel_path, str) and rel_path.strip():
            raw = rel_path.strip().replace("\\", "/")
            if raw.lower().startswith("_trash/"):
                rel = raw[len("_trash/"):]
                candidate = (TRASH_DIR / rel).resolve()
                if not is_within(candidate, TRASH_DIR.resolve()):
                    self.send_error_json(HTTPStatus.FORBIDDEN, "relPath 超出 _trash 目录范围")
                    return
            else:
                rel = raw[len("library/"):] if raw.lower().startswith("library/") else raw
                candidate = (LIBRARY_DIR / rel).resolve()
                if not is_within(candidate, LIBRARY_DIR.resolve()):
                    self.send_error_json(HTTPStatus.FORBIDDEN, "relPath 超出 library 目录范围")
                    return
            if not candidate.exists():
                self.send_error_json(HTTPStatus.NOT_FOUND, "文件不存在: %s" % rel_path)
                return
            target = candidate
        elif isinstance(abs_path, str) and abs_path.strip():
            candidate = Path(abs_path.strip())
            if not candidate.exists():
                self.send_error_json(HTTPStatus.NOT_FOUND, "路径不存在: %s" % abs_path)
                return
            target = candidate.resolve()
        else:
            self.send_error_json(HTTPStatus.BAD_REQUEST, "需要 relPath 或 absPath")
            return

        if sys.platform.startswith("win"):
            try:
                subprocess.Popen(
                    ["explorer", "/select,", str(target)],
                    close_fds=True,
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
            except OSError as exc:
                self.send_error_json(HTTPStatus.INTERNAL_SERVER_ERROR, "调用资源管理器失败: %s" % exc)
                return
        elif sys.platform == "darwin":
            try:
                subprocess.Popen(
                    ["open", "-R", str(target)],
                    close_fds=True,
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
            except OSError as exc:
                self.send_error_json(HTTPStatus.INTERNAL_SERVER_ERROR, "调用 Finder 失败: %s" % exc)
                return
        else:
            try:
                subprocess.Popen(
                    ["xdg-open", str(target.parent)],
                    close_fds=True,
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
            except OSError as exc:
                self.send_error_json(HTTPStatus.INTERNAL_SERVER_ERROR, "调用文件管理器失败: %s" % exc)
                return
        self.send_json(HTTPStatus.OK, {"ok": True, "path": str(target)})


# ---------------------------------------------------------------------------
# 启动逻辑
# ---------------------------------------------------------------------------

def is_port_in_use(host: str, port: int) -> bool:
    """主动发起 TCP 连接探测端口是否已被占用（避免 Windows SO_REUSEADDR 静默重复绑定）。"""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.settimeout(0.25)
        return sock.connect_ex((host, port)) == 0


def is_same_vault_running(host: str, port: int) -> bool:
    """检查占用该端口的是否就是当前明日方舟矢量图库服务本身（校验专属 X-App 头，绝不与其他程序串台）。"""
    url = "http://%s:%d/api/catalog" % (host, port)
    try:
        req = urllib.request.Request(url, method="HEAD")
        with urllib.request.urlopen(req, timeout=0.6) as resp:
            if resp.status == 200 and resp.headers.get("X-App") == "PRTS-Vector-Vault":
                return True
    except Exception:
        pass
    return False


def get_port_owner_hint(port: int) -> str:
    """跨平台查出占用该端口的进程名与 PID，便于排查冲突。"""
    if sys.platform.startswith("win"):
        try:
            out = subprocess.check_output(
                ["netstat", "-ano", "-p", "TCP"],
                text=True,
                encoding="gbk",
                errors="ignore",
                timeout=2,
            )
            pid = None
            needle = f":{port}"
            for line in out.splitlines():
                parts = line.split()
                if len(parts) >= 5 and parts[3].upper() == "LISTENING" and parts[1].endswith(needle):
                    pid = parts[4]
                    break
            if not pid:
                return ""
            tl = subprocess.check_output(
                ["tasklist", "/FI", f"PID eq {pid}", "/FO", "CSV", "/NH"],
                text=True,
                encoding="gbk",
                errors="ignore",
                timeout=2,
            ).strip()
            if tl and tl.startswith('"'):
                proc_name = tl.split('","')[0].strip('"')
                return f"占用进程: {proc_name} (PID {pid})"
            return f"占用 PID: {pid}"
        except Exception:
            return ""
    try:
        out = subprocess.check_output(
            ["lsof", "-nP", f"-iTCP:{port}", "-sTCP:LISTEN"],
            text=True,
            errors="ignore",
            timeout=2,
        )
        lines = [ln for ln in out.splitlines() if ln.strip()]
        if len(lines) >= 2:
            parts = lines[1].split()
            if len(parts) >= 2:
                return f"占用进程: {parts[0]} (PID {parts[1]})"
    except Exception:
        pass
    return ""


class VaultServer(ThreadingHTTPServer):
    """并发服务器; 禁用 Windows SO_REUSEADDR 防止端口静默重叠, 忽略客户端断连堆栈。"""
    allow_reuse_address = False
    daemon_threads = True

    def server_bind(self):
        if sys.platform.startswith("win") and hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            try:
                self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            except OSError:
                pass
        super().server_bind()

    def handle_error(self, request, client_address):
        exc = sys.exc_info()[1]
        if isinstance(exc, (ConnectionResetError, ConnectionAbortedError, BrokenPipeError)):
            return
        super().handle_error(request, client_address)


def create_server(start_port: int, max_scan: int = 30) -> VaultServer:
    """从 start_port 开始做端口冲突检测并绑定, 被其他程序占用则自动顺延。"""
    end_port = min(start_port + max_scan, 65535)
    last_err = None
    for port in range(start_port, end_port + 1):
        if is_port_in_use(BIND_HOST, port):
            owner = get_port_owner_hint(port)
            hint = f" ({owner})" if owner else ""
            print(f"[端口冲突] 端口 {port} 已被占用{hint}，尝试下一个端口...")
            last_err = OSError(f"端口 {port} 已被占用")
            continue
        try:
            return VaultServer((BIND_HOST, port), VaultHandler)
        except OSError as exc:
            last_err = exc
            owner = get_port_owner_hint(port)
            hint = f" ({owner})" if owner else ""
            print("[端口冲突] 端口 %d 绑定失败%s: %s，尝试下一个..." % (port, hint, exc.strerror or exc))
    raise SystemExit("错误: 端口 %d-%d 均被占用或不可用 (%s)" % (start_port, end_port, last_err))


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="明日方舟矢量图库 · 本地 HTTP 服务")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT,
                        help="起始端口 (默认 %d, 冲突时自动递增检测空闲端口)" % DEFAULT_PORT)
    parser.add_argument("--no-browser", action="store_true", help="启动后不自动打开浏览器")
    parser.add_argument("--force-new", action="store_true", help="即使已有实例运行也强制在下一空闲端口新开实例")
    args = parser.parse_args(argv)

    if not 1 <= args.port <= 65535:
        parser.error("--port 必须在 1-65535 之间")

    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, OSError):
        pass

    # 启动前冲突检测：若目标端口已是本图库服务在运行，直接复用并打开页面，避免重复启动
    if not args.force_new and is_port_in_use(BIND_HOST, args.port) and is_same_vault_running(BIND_HOST, args.port):
        existing_url = "http://%s:%d/" % (BIND_HOST, args.port)
        print("=" * 56)
        print(" [检测] 明日方舟矢量图库已在端口 %d 运行中！" % args.port)
        print(" 访问地址: %s" % existing_url)
        print(" 无需重复启动；如需强行多开可加参数 --force-new")
        print("=" * 56)
        if not args.no_browser:
            webbrowser.open(existing_url)
        return 0

    httpd = create_server(args.port)
    port = httpd.server_address[1]
    url = "http://%s:%d/" % (BIND_HOST, port)

    print("=" * 56)
    print(" 明日方舟矢量图库 · 本地服务已启动")
    if port != args.port:
        print(" [提示] 原端口 %d 存在冲突，已自动切换至空闲端口 %d" % (args.port, port))
    print(" 访问地址: %s" % url)
    print(" 项目目录: %s" % ROOT)
    print(" 配置文件: %s" % OVERRIDES_FILE)
    print(" 按 Ctrl+C 停止服务")
    print("=" * 56)

    if not args.no_browser:
        threading.Timer(BROWSER_DELAY, lambda: webbrowser.open(url)).start()

    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n正在停止服务...")
    finally:
        httpd.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
