"""整理招募卡池，產生網站使用的 return_data_example/gacha_pools.json。

限時 PU 池由 update_game_data.py 自動更新；各陣營池要用該陣營的帳號才看得到，
把各帳號的 actor_pools 回應存成檔案後手動匯入：

    python scripts/actor_pools.py                      # 匯入 return_data_example/actor_pools.json
    python scripts/actor_pools.py 臺灣.json 香港.json   # 一次匯入多個帳號
    python scripts/actor_pools.py --dry-run a.json     # 只檢查，不寫檔

檔案內容可以是原始回應、整段 WebSocket 訊息，或把好幾個帳號的回應接在同一個檔案裡。
匯入是合併：以卡池 id 為準更新，沒出現的卡池會保留，已結束的限時池會移除。
原始回應含帳號的招募券數量，這裡只留白名單欄位，原始檔不要進版控。
"""

from __future__ import annotations

import argparse
import json
import sys
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import changelog

ROOT = Path(__file__).resolve().parents[1]
DATA_DIR = ROOT / "return_data_example"
RAW_PATH = DATA_DIR / "actor_pools.json"
POOLS_PATH = DATA_DIR / "gacha_pools.json"


def parse_time(value: Any) -> datetime | None:
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=UTC)


def is_expired(pool: dict[str, Any], now: datetime) -> bool:
    # 常駐池的 valid_to 停在過去卻仍開放，所以只有限時池看結束時間
    ends_at = parse_time(pool.get("valid_to"))
    return bool(pool.get("limited_time") and ends_at and ends_at <= now)


def normalize_pool(raw: dict[str, Any]) -> dict[str, Any]:
    picks = raw.get("actor_picks")
    if raw.get("id") is None or not raw.get("name") or not isinstance(picks, list) or not picks:
        raise ValueError(f"卡池 {raw.get('id')} 缺少名稱或角色清單")
    return {
        "id": raw["id"],
        "name": str(raw["name"]).strip(),
        "nation_id": raw.get("nation_id"),
        "alliance_id": raw.get("alliance_id"),
        "limited_time": bool(raw.get("limited_time")),
        "original": bool(raw.get("original")),
        "valid_from": raw.get("valid_from"),
        "valid_to": raw.get("valid_to"),
        "feature_actor": raw.get("feature_actor_prototype"),
        "feature_image": raw.get("feature_actor_prototype_image"),
        "feature_description": str(raw.get("feature_description") or "").strip(),
        "picks": sorted(
            (
                {
                    "name": pick["name"],
                    "scarcity": pick["scarcity"],
                    "nation_id": pick.get("nation_id"),
                    "probability": pick["probability"],
                    "mark_up": bool(pick.get("mark_up")),
                }
                for pick in picks
            ),
            key=lambda pick: ({"SSR": 0, "SR": 1}.get(pick["scarcity"], 2), -pick["probability"], pick["name"]),
        ),
    }


def merge_pools(
    existing: list[dict[str, Any]], responses: list[dict[str, Any]], now: datetime
) -> tuple[list[dict[str, Any]], list[str]]:
    """合併多份回應，回傳 (卡池清單, 同一 id 但內容不同的警告)。"""
    merged = {pool["id"]: pool for pool in existing}
    incoming: dict[Any, dict[str, Any]] = {}
    conflicts = []
    for response in responses:
        for raw in response["actor_pools"]:
            pool = normalize_pool(raw)
            previous = incoming.get(pool["id"])
            if previous is not None and previous != pool:
                fields = "、".join(key for key in pool if pool[key] != previous[key])
                conflicts.append(f"卡池 {pool['id']}「{pool['name']}」在不同帳號的內容不同（{fields}），採用後面那份")
            incoming[pool["id"]] = pool
    merged.update(incoming)
    pools = [pool for pool in merged.values() if not is_expired(pool, now)]
    # 限時池在前、新開的優先；其餘依陣營排列
    limited = sorted((p for p in pools if p["limited_time"]), key=lambda p: str(p["valid_from"]), reverse=True)
    regular = sorted((p for p in pools if not p["limited_time"]), key=lambda p: (p["nation_id"] or 0, p["id"]))
    return limited + regular, conflicts


def find_responses(value: Any) -> list[dict[str, Any]]:
    """從任意巢狀結構找出含 actor_pools 清單的物件。"""
    if isinstance(value, dict):
        if isinstance(value.get("actor_pools"), list):
            return [value]
        value = list(value.values())
    if isinstance(value, list):
        return [found for item in value for found in find_responses(item)]
    return []


def read_responses(path: Path) -> list[dict[str, Any]]:
    text = path.read_text(encoding="utf-8-sig")
    decoder = json.JSONDecoder()
    responses, position = [], 0
    while True:
        while position < len(text) and text[position] in " \t\r\n,;":
            position += 1
        if position >= len(text):
            break
        value, position = decoder.raw_decode(text, position)
        responses += find_responses(value)
    if not responses:
        raise ValueError("找不到 actor_pools 資料")
    return responses


def load_pools(path: Path = POOLS_PATH) -> list[dict[str, Any]]:
    return (changelog.load_json(path) or {}).get("pools") or []


def build_payload(pools: list[dict[str, Any]], now: datetime) -> dict[str, Any]:
    return {"updated_at": now.isoformat(), "pools": pools}


def describe(pools: list[dict[str, Any]], nations: list[dict[str, Any]]) -> str:
    names = {nation["id"]: nation["name"] for nation in nations}
    lines = []
    for pool in pools:
        if pool["limited_time"]:
            ends_at = parse_time(pool["valid_to"])
            kind = f"限時，{ends_at.astimezone():%Y-%m-%d %H:%M} 結束" if ends_at else "限時"
        else:
            # 常駐池兩大陣營各有一個，名稱相同，要標出來才分得清楚
            alliance = {1: "共產陣營", 2: "反共陣營"}.get(pool["alliance_id"], "")
            kind = f"{names.get(pool['nation_id'], pool['nation_id'])}陣營池" if pool["nation_id"] else f"{alliance}常駐"
        lines.append(f"  [{pool['id']}] {pool['name']}（{kind}）主打 {pool['feature_actor'] or '無'}，{len(pool['picks'])} 名角色")
    covered = {pool["nation_id"] for pool in pools if not pool["limited_time"]}
    missing = [nation["name"] for nation in nations if nation.get("player_joinable") and nation["id"] not in covered]
    if missing:
        lines.append(f"  還沒有陣營池：{'、'.join(missing)}")
    return "\n".join(lines)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("files", nargs="*", type=Path, default=[RAW_PATH], help="actor_pools 回應檔，可多個")
    parser.add_argument("--dry-run", action="store_true", help="只檢查，不寫檔")
    args = parser.parse_args()
    sys.stdout.reconfigure(encoding="utf-8")

    responses = []
    for path in args.files:
        try:
            found = read_responses(path)
        except (OSError, ValueError) as error:
            print(f"讀取 {path} 失敗：{error}")
            return 1
        print(f"{path.name}：{len(found)} 份回應")
        responses += found

    now = datetime.now(UTC)
    try:
        pools, conflicts = merge_pools(load_pools(), responses, now)
    except (KeyError, TypeError, ValueError) as error:
        print(f"卡池格式不正確，未寫入：{error}")
        return 1
    for conflict in conflicts:
        print(f"注意：{conflict}")
    nations = (changelog.load_json(DATA_DIR / "nation.json") or {}).get("nations") or []
    print(describe(pools, nations))

    if not args.dry_run:
        from update_game_data import write_json_atomic

        write_json_atomic(POOLS_PATH, build_payload(pools, now))
        print(f"已寫入 {POOLS_PATH.relative_to(ROOT).as_posix()}，共 {len(pools)} 個卡池")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
