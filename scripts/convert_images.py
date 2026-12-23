"""把網站會發布的 PNG / GIF / JPG 轉成 WebP，節省 GitHub Pages 容量。

    python scripts/convert_images.py            # 轉檔，驗證通過後刪除原檔
    python scripts/convert_images.py --keep     # 轉檔但保留原檔
    python scripts/convert_images.py --dry-run  # 只列出會處理的檔案

只處理 git 看得到的檔案（已追蹤，或未追蹤但沒有被 .gitignore 排除），被忽略的素材不會動。
JSON 裡仍是遊戲原始的 .png / .gif 路徑，由 js/app.js 的 getAssetPath() 換成 .webp。

需要 ffmpeg（含 libwebp）。
"""

from __future__ import annotations

import argparse
import os
import shutil
import struct
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SOURCE_DIRS = ["passionfruit/images", "guides/images"]
SOURCE_SUFFIXES = {".png", ".gif", ".jpg", ".jpeg"}
ANIMATED_QUALITY = 80
STILL_QUALITY = 90
# 無損檔只要不比有損大超過這個倍數就用無損（圖示、線稿類通常如此）
LOSSLESS_TOLERANCE = 1.15


def list_sources() -> list[Path]:
    output = subprocess.run(
        ["git", "ls-files", "-z", "-co", "--exclude-standard", "--", *SOURCE_DIRS],
        cwd=ROOT, check=True, capture_output=True,
    ).stdout.decode("utf-8")
    paths = {ROOT / name for name in output.split("\0") if name}
    return sorted(p for p in paths if p.suffix.lower() in SOURCE_SUFFIXES and p.is_file())


def ffmpeg(source: Path, target: Path, *options: str) -> None:
    subprocess.run(
        ["ffmpeg", "-v", "error", "-nostdin", "-threads", "1", "-y", "-i", str(source), *options, "-f", "webp", str(target)],
        check=True, capture_output=True,
    )


def gif_info(path: Path) -> tuple[int, int, int, int]:
    """回傳 (寬, 高, 影格數, 總長度 ms)。"""
    data = path.read_bytes()
    width, height, flags = struct.unpack_from("<HHB", data, 6)
    pos = 13 + (3 << ((flags & 7) + 1) if flags & 0x80 else 0)
    frames = duration = 0

    def skip_blocks(at: int) -> int:
        while data[at]:
            at += data[at] + 1
        return at + 1

    while pos < len(data) and data[pos] != 0x3B:
        if data[pos] == 0x21:
            if data[pos + 1] == 0xF9:
                duration += struct.unpack_from("<H", data, pos + 4)[0] * 10
            pos = skip_blocks(pos + 2)
        elif data[pos] == 0x2C:
            frames += 1
            local = data[pos + 9]
            pos = skip_blocks(pos + 10 + (3 << ((local & 7) + 1) if local & 0x80 else 0) + 1)
        else:
            raise ValueError(f"GIF 結構無法解析：{path}")
    return width, height, frames, duration


def webp_info(path: Path) -> tuple[int, int, int, int]:
    """回傳 (寬, 高, 影格數, 總長度 ms)；靜態圖的影格數為 1、長度為 0。"""
    data = path.read_bytes()
    if data[:4] != b"RIFF" or data[8:12] != b"WEBP" or struct.unpack_from("<I", data, 4)[0] + 8 > len(data):
        raise ValueError(f"WebP 檔案不完整：{path}")
    width = height = frames = duration = 0
    pos = 12
    while pos + 8 <= len(data):
        tag, size = data[pos:pos + 4], struct.unpack_from("<I", data, pos + 4)[0]
        body = pos + 8
        if tag == b"VP8X":
            width = int.from_bytes(data[body + 4:body + 7], "little") + 1
            height = int.from_bytes(data[body + 7:body + 10], "little") + 1
        elif tag == b"ANMF":
            frames += 1
            duration += int.from_bytes(data[body + 12:body + 15], "little")
        elif tag == b"VP8L" and not width:
            bits = struct.unpack_from("<I", data, body + 1)[0]
            width, height = (bits & 0x3FFF) + 1, (bits >> 14 & 0x3FFF) + 1
        elif tag == b"VP8 " and not width:
            width, height = (value & 0x3FFF for value in struct.unpack_from("<HH", data, body + 6))
        pos = body + size + (size & 1)
    return width, height, frames or 1, duration


def still_size(path: Path) -> tuple[int, int]:
    output = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", str(path)],
        check=True, capture_output=True, text=True,
    ).stdout.strip().rstrip(",")
    width, height = output.split(",")[:2]
    return int(width), int(height)


def verify(source: Path, target: Path) -> None:
    width, height, frames, duration = webp_info(target)
    if source.suffix.lower() == ".gif":
        gif_width, gif_height, gif_frames, gif_duration = gif_info(source)
        if (width, height) != (gif_width, gif_height):
            raise ValueError(f"尺寸不符 {width}x{height} != {gif_width}x{gif_height}")
        # 編碼器會合併相同影格，所以比對總長度而不是影格數
        if gif_frames > 1 and (frames < 2 or abs(duration - gif_duration) > 100):
            raise ValueError(f"動畫長度不符 {frames} 格 {duration}ms，原檔 {gif_frames} 格 {gif_duration}ms")
    elif (width, height) != still_size(source):
        raise ValueError("尺寸不符")


def convert(source: Path) -> Path:
    target = source.with_suffix(".webp")
    if target.exists() and target.stat().st_mtime >= source.stat().st_mtime:
        verify(source, target)
        return target

    # 先寫暫存檔再改名，中途中斷不會留下壞檔
    lossy = target.with_name(target.name + ".lossy.tmp")
    lossless = target.with_name(target.name + ".lossless.tmp")
    try:
        if source.suffix.lower() == ".gif":
            ffmpeg(source, lossy, "-c:v", "libwebp_anim", "-quality", str(ANIMATED_QUALITY), "-compression_level", "4", "-loop", "0")
            best = lossy
        else:
            ffmpeg(source, lossy, "-frames:v", "1", "-c:v", "libwebp", "-quality", str(STILL_QUALITY), "-compression_level", "6")
            ffmpeg(source, lossless, "-frames:v", "1", "-c:v", "libwebp", "-lossless", "1", "-quality", "90", "-compression_level", "6")
            best = lossless if lossless.stat().st_size <= lossy.stat().st_size * LOSSLESS_TOLERANCE else lossy
        verify(source, best)
        os.replace(best, target)
    finally:
        lossy.unlink(missing_ok=True)
        lossless.unlink(missing_ok=True)
    return target


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--keep", action="store_true", help="轉檔後保留原檔")
    parser.add_argument("--dry-run", action="store_true", help="只列出會處理的檔案")
    parser.add_argument("--jobs", type=int, default=max(1, (os.cpu_count() or 2) // 2), help="同時轉檔數，預設為 CPU 執行緒的一半")
    args = parser.parse_args()
    sys.stdout.reconfigure(encoding="utf-8")

    sources = list_sources()
    targets: dict[str, Path] = {}
    for source in sources:
        key = str(source.with_suffix(".webp")).lower()
        if key in targets:
            print(f"同名圖檔會互相覆蓋，請先處理：{targets[key]} / {source}")
            return 1
        targets[key] = source

    if args.dry_run:
        for source in sources:
            print(source.relative_to(ROOT).as_posix())
        print(f"共 {len(sources)} 張")
        return 0
    if sources and not (shutil.which("ffmpeg") and shutil.which("ffprobe")):
        print("找不到 ffmpeg / ffprobe，請先安裝")
        return 1

    # 大檔先跑，最後才不會剩一個在拖時間
    sources.sort(key=lambda path: path.stat().st_size, reverse=True)
    before = after = 0
    failed = []
    with ThreadPoolExecutor(max_workers=args.jobs) as pool:
        futures = {pool.submit(convert, source): source for source in sources}
        for index, future in enumerate(as_completed(futures), 1):
            source = futures[future]
            name = source.relative_to(ROOT).as_posix()
            try:
                target = future.result()
            except (subprocess.CalledProcessError, ValueError, OSError, IndexError, struct.error) as error:
                stderr = getattr(error, "stderr", b"") or b""
                failed.append(name)
                print(f"失敗 {name}：{error} {stderr.decode('utf-8', 'replace').strip()}", flush=True)
                continue
            before += source.stat().st_size
            after += target.stat().st_size
            if not args.keep:
                source.unlink()
            if index % 50 == 0 or index == len(sources):
                print(f"{index}/{len(sources)}", flush=True)

    print(f"完成 {len(sources) - len(failed)} 張，{before / 1e6:.1f} MB → {after / 1e6:.1f} MB")
    if failed:
        print(f"失敗 {len(failed)} 張，原檔已保留")
    if sources:
        print("記得執行 python generate_image_index.py 更新圖片索引")
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
