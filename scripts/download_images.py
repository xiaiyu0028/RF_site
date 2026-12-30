"""從遊戲的 media server 下載網站缺少的圖片，轉成 WebP 並更新圖片索引。

    python scripts/download_images.py            # 補齊缺少的圖片
    python scripts/download_images.py --dry-run  # 只列出缺少的圖片，不下載
    python scripts/download_images.py /images/actor/gif/tachieTW04.gif  # 指定路徑，已存在也會重抓（官方換圖時用）

圖片清單來自已抓下來的 JSON（角色、國策、城鎮、地點、卡池）裡的 /images/... 路徑，
並依角色代碼補上 JSON 沒列出的頭像 / 半身 / 全身 / 動態 / 祕笈圖。
造型代碼主要來自 cal_power/actors.jsonl（各帳號擁有的造型），沒有這個檔就只有基本造型。
.gitignore 排除的素材網站用不到，不會下載。

遊戲主程式的 remoteAssets 就是 MEDIA_BASE，路徑與 JSON 相同，不需要登入。
需要 ffmpeg（含 libwebp）。
"""

from __future__ import annotations

import argparse
import json
import re
import shutil
import struct
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any, Iterable, Iterator

import requests

import convert_images

ROOT = Path(__file__).resolve().parents[1]
MEDIA_BASE = "https://media.komisureiya.com"
ASSET_DIR = ROOT / "passionfruit"
TIMEOUT = 60
JOBS = 4

SOURCES = [
    "cal_power/unique_actors.json",
    "cal_power/weapons.json",
    "cal_power/actors.jsonl",
    "return_data_example/nation.json",
    "return_data_example/cities.json",
    "return_data_example/city_sites.json",
    "return_data_example/gacha_pools.json",
    "return_data_example/backpack.json",  # 自己帳號的背包（不進版控，沒有就略過），用來補道具與符文圖
]
# 路徑會直接變成本機檔名，所以只接受單純的字元，也不允許 ..
IMAGE_PATH = re.compile(r"/images/(?:[\w-][\w .-]*/)*[\w-][\w .-]*\.(?:png|gif|jpe?g)", re.IGNORECASE)
ACTOR_IMAGE = re.compile(r"/images/actor/(?:head/avatar|half/bust|gif/tachie|half_full/|piece/esoterica)(\w+)\.\w+")
ACTOR_TEMPLATES = [
    "/images/actor/head/avatar{}.png",
    "/images/actor/half/bust{}.png",
    "/images/actor/half_full/{}.png",
    "/images/actor/gif/tachie{}.gif",
    "/images/actor/piece/esoterica{}.png",
]


def iter_strings(value: Any) -> Iterator[str]:
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for item in value.values():
            yield from iter_strings(item)
    elif isinstance(value, list):
        for item in value:
            yield from iter_strings(item)


def is_image_path(text: str) -> bool:
    return IMAGE_PATH.fullmatch(text) is not None and ".." not in text


def referenced_images(root: Path = ROOT) -> set[str]:
    """JSON 裡實際出現的圖片路徑。"""
    paths = set()
    for name in SOURCES:
        source = root / name
        if not source.exists():
            continue
        text = source.read_text(encoding="utf-8")
        documents = text.splitlines() if source.suffix == ".jsonl" else [text]
        for document in documents:
            if document.strip():
                paths.update(filter(is_image_path, iter_strings(json.loads(document))))
    return paths


def derived_images(paths: Iterable[str]) -> set[str]:
    """由角色代碼推出的其他圖片；不保證 media server 上每一張都有。"""
    codes = {match[1] for match in map(ACTOR_IMAGE.fullmatch, paths) if match}
    return {template.format(code) for code in codes for template in ACTOR_TEMPLATES}


def original_file(path: str) -> Path:
    return ASSET_DIR / path.lstrip("/")


def published_file(path: str) -> Path:
    return original_file(path).with_suffix(".webp")


def drop_ignored(paths: set[str]) -> set[str]:
    by_file = {published_file(path).relative_to(ROOT).as_posix(): path for path in paths}
    if not by_file:
        return set()
    result = subprocess.run(
        ["git", "check-ignore", "-z", "--stdin"],
        cwd=ROOT, input="\0".join(by_file).encode("utf-8"), capture_output=True,
    )
    if result.returncode not in (0, 1):  # 1 代表沒有任何一個被忽略
        raise RuntimeError(f"git check-ignore 失敗：{result.stderr.decode('utf-8', 'replace').strip()}")
    ignored = set(result.stdout.decode("utf-8").split("\0"))
    return {path for name, path in by_file.items() if name not in ignored}


def fetch(session: requests.Session, path: str) -> bool:
    """下載並轉檔，回傳 False 代表 media server 上沒有這張圖。"""
    response = session.get(MEDIA_BASE + path, timeout=TIMEOUT)
    if response.status_code == 404:
        return False
    response.raise_for_status()
    if not response.headers.get("Content-Type", "").startswith("image/"):
        raise ValueError(f"回應不是圖片：{response.headers.get('Content-Type')}")

    source = original_file(path)
    source.parent.mkdir(parents=True, exist_ok=True)
    try:
        source.write_bytes(response.content)
        convert_images.convert(source)
    finally:
        source.unlink(missing_ok=True)
    return True


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("paths", nargs="*", metavar="/images/...", help="只下載指定的遊戲路徑，已存在也會重抓")
    parser.add_argument("--dry-run", action="store_true", help="只列出要下載的圖片")
    return parser.parse_args()


def main() -> int:
    sys.stdout.reconfigure(encoding="utf-8")
    args = parse_args()

    if args.paths:
        invalid = [path for path in args.paths if not is_image_path(path)]
        if invalid:
            print(f"路徑格式不對，應為 /images/... 開頭的 png / gif / jpg：{'、'.join(invalid)}")
            return 1
        referenced, wanted = set(args.paths), set(args.paths)
    else:
        referenced = referenced_images()
        missing = {path for path in referenced | derived_images(referenced) if not published_file(path).exists()}
        wanted = drop_ignored(missing)

    if not wanted:
        print("沒有缺少的圖片。")
        return 0
    if args.dry_run:
        for path in sorted(wanted):
            print(path if path in referenced else f"{path}（推測，伺服器上不一定有）")
        print(f"共 {len(wanted)} 張")
        return 0
    if not (shutil.which("ffmpeg") and shutil.which("ffprobe")):
        print("找不到 ffmpeg / ffprobe，請先安裝")
        return 1

    downloaded, absent, failed = [], [], []
    with requests.Session() as session, ThreadPoolExecutor(max_workers=JOBS) as pool:
        futures = {path: pool.submit(fetch, session, path) for path in sorted(wanted)}
        for path, future in futures.items():
            try:
                found = future.result()
            except (requests.RequestException, subprocess.CalledProcessError, ValueError, OSError, IndexError, struct.error) as error:
                failed.append(path)
                print(f"失敗 {path}：{error}", flush=True)
                continue
            (downloaded if found else absent).append(path)
            if found:
                print(f"已下載 {path}", flush=True)

    absent = [path for path in absent if path in referenced]
    if absent:
        print(f"資料有列出但 media server 上沒有的圖片 {len(absent)} 張：{'、'.join(absent)}")
    print(f"下載 {len(downloaded)} 張，失敗 {len(failed)} 張")
    if downloaded:
        subprocess.run([sys.executable, str(ROOT / "generate_image_index.py")], cwd=ROOT, check=True)
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
