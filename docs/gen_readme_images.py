# -*- coding: utf-8 -*-
"""用代码渲染 README 配图。

做法：预览页（docs/preview/*.html）是纯 HTML/CSS 的界面与示意图，数据全部为合成演示数据，
不含任何真实用户名、本机路径、Token 或本机插件/Profile 信息。本脚本调用本机 Chromium 内核
浏览器（Chrome / Edge）无头模式，把预览页逐张截图到 docs/images/*.png。

用法：
    python docs/gen_readme_images.py
可选环境变量 README_RENDER_BROWSER 指定浏览器可执行文件路径。
"""
from __future__ import annotations

import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PREVIEW_DIR = ROOT / "docs" / "preview"
OUT_DIR = ROOT / "docs" / "images"

# (预览页, 输出图, 视口宽, 视口高)
JOBS = [
    ("layout.html", "layout.png", 1440, 900),
    ("desktop.html", "desktop.png", 1440, 900),
    ("features.html", "features.png", 1280, 640),
    ("concept.html", "concept.png", 1280, 682),
    ("modpack.html", "modpack.png", 1280, 620),
]


def find_browser() -> Path:
    env = os.environ.get("README_RENDER_BROWSER")
    candidates = [
        env,
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        shutil.which("google-chrome"),
        shutil.which("chromium"),
        shutil.which("chromium-browser"),
        shutil.which("msedge"),
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    ]
    for c in candidates:
        if c and Path(c).exists():
            return Path(c)
    raise SystemExit("未找到 Chrome / Edge，可用环境变量 README_RENDER_BROWSER 指定浏览器路径")


def render(browser: Path, html: Path, out: Path, width: int, height: int) -> None:
    out.parent.mkdir(parents=True, exist_ok=True)
    if out.exists():
        out.unlink()

    profile_dir = Path(os.environ.get("TEMP", "/tmp")) / "dsh-manager-readme-render"
    profile_dir.mkdir(parents=True, exist_ok=True)
    url = html.resolve().as_uri()

    cmd = [
        str(browser),
        "--headless=new",
        "--disable-gpu",
        "--hide-scrollbars",
        "--no-first-run",
        "--disable-extensions",
        f"--user-data-dir={profile_dir}",
        f"--window-size={width},{height}",
        "--force-device-scale-factor=1",
        f"--screenshot={out}",
        url,
    ]
    subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=60)

    # Windows 下浏览器启动器可能先返回，等截图文件真正落盘
    for _ in range(100):
        if out.exists() and out.stat().st_size > 0:
            break
        time.sleep(0.2)
    else:
        raise RuntimeError(f"渲染失败（未生成图片）：{html.name} -> {out.name}")


def main() -> int:
    browser = find_browser()
    print(f"使用浏览器：{browser}")
    for html_name, png_name, width, height in JOBS:
        html = PREVIEW_DIR / html_name
        if not html.exists():
            raise SystemExit(f"缺少预览页：{html}")
        out = OUT_DIR / png_name
        render(browser, html, out, width, height)
        print(f"已生成 docs/images/{png_name}（{width}x{height}）")
    return 0


if __name__ == "__main__":
    sys.exit(main())