"""Fetch the public nation and city snapshots used by the static site.

Credentials are supplied through the environment or an ignored local .env file.
The script never prints credentials, user IDs, or session tokens.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import re
import tempfile
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from urllib.parse import quote

import requests
import websockets

import actor_pools
import changelog

API_BASE = "https://api.komisureiya.com/api"
WS_BASE = "wss://api.komisureiya.com/socket/websocket"
APP_VERSION = "3.2"
APP_VERSION_FULL = "3.2.0"
APP_KEY = "t9cTpsbSCYcJgsrrC"
PROJECT_ROOT = Path(__file__).resolve().parents[1]
GameRequest = Callable[[str, dict[str, Any], str], Awaitable[dict[str, Any]]]


class UpdateError(RuntimeError):
    """Raised when the remote response cannot safely replace local data."""


def load_local_env(path: Path) -> None:
    try:
        lines = path.read_text(encoding="utf-8-sig").splitlines()
    except FileNotFoundError:
        return

    for line_number, line in enumerate(lines, start=1):
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        key, separator, value = line.partition("=")
        key, value = key.strip(), value.strip()
        if not separator or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", key):
            raise UpdateError(f".env 第 {line_number} 行必須使用 KEY=VALUE 格式。")
        if value.startswith(("'", '"')):
            if len(value) < 2 or value[-1] != value[0]:
                raise UpdateError(f".env 第 {line_number} 行缺少結尾引號。")
            value = value[1:-1]
        if key.startswith("RF_"):
            os.environ.setdefault(key, value)


def login(email: str, password: str, timeout: int) -> tuple[str, str]:
    response = requests.post(
        f"{API_BASE}/users/log_in",
        data={
            "user[email]": email,
            "user[password]": password,
            "locale": "zh_TW",
            "key": os.environ.get("RF_APP_KEY", APP_KEY),
            "app_version": os.environ.get("RF_APP_VERSION", APP_VERSION),
            "app_version_full": os.environ.get("RF_APP_VERSION_FULL", APP_VERSION_FULL),
        },
        headers={
            "Content-Type": "application/x-www-form-urlencoded",
            "Accept": "application/json, text/plain, */*",
            "User-Agent": (
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                "AppleWebKit/537.36 (KHTML, like Gecko) "
                "Chrome/136.0.0.0 Safari/537.36"
            ),
        },
        timeout=timeout,
    )
    response.raise_for_status()
    payload = response.json()
    if not isinstance(payload, dict):
        raise UpdateError("遊戲登入回應格式不正確。")
    data = payload.get("data")
    if payload.get("status") != "ok" or not isinstance(data, dict):
        raise UpdateError("遊戲登入失敗，請確認 CI Secrets 與帳號狀態。")
    token, user_id = data.get("user_token"), data.get("user_id")
    if not token or not user_id:
        raise UpdateError("登入回應缺少建立資料連線所需的資訊。")
    return str(token), str(user_id)


@asynccontextmanager
async def game_channel(token: str, user_id: str, timeout: int) -> AsyncIterator[GameRequest]:
    app_version_full = os.environ.get("RF_APP_VERSION_FULL", APP_VERSION_FULL)
    ws_url = f"{WS_BASE}?userToken={quote(token, safe='')}&locale=zh_TW&app_version_full={app_version_full}&vsn=2.0.0"
    topic = f"player:{user_id}"
    async with websockets.connect(
        ws_url,
        ping_interval=15,
        ping_timeout=30,
        close_timeout=timeout,
        max_size=10 * 1024 * 1024,
        max_queue=32,
    ) as websocket:

        async def wait_for_reply(ref: str) -> dict[str, Any]:
            while True:
                raw = await asyncio.wait_for(websocket.recv(), timeout=timeout)
                message = json.loads(raw)
                if not (isinstance(message, list) and len(message) >= 5 and str(message[1]) == ref and message[3] == "phx_reply"):
                    continue
                reply = message[4]
                if not isinstance(reply, dict) or reply.get("status") != "ok" or not isinstance(reply.get("response"), dict):
                    raise UpdateError("遊戲資料連線請求未成功。")
                return reply["response"]

        await websocket.send(json.dumps(["6", "6", topic, "phx_join", {"fake": "ChannelPlayer", "fake2": 1}]))
        await wait_for_reply("6")

        async def request(event: str, payload: dict[str, Any], ref: str) -> dict[str, Any]:
            await websocket.send(json.dumps(["6", ref, topic, event, payload]))
            return await wait_for_reply(ref)

        yield request


async def request_snapshot(
    token: str,
    user_id: str,
    timeout: int,
    city_sites_mode: str = "visitable",
    city_sites_delay: float = 0.35,
) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any] | None]:
    async with game_channel(token, user_id, timeout) as request:
        nations = await request("nations", {"body": ""}, "14")
        cities = await request("cities", {"body": ""}, "15")

        city_sites: dict[str, Any] | None = None
        if city_sites_mode != "off":
            city_sites = await request_city_sites(
                request,
                cities.get("cities") or [],
                city_sites_mode,
                city_sites_delay,
            )

        return nations, cities, city_sites


async def request_actor_pools(token: str, user_id: str, timeout: int) -> dict[str, Any]:
    async with game_channel(token, user_id, timeout) as request:
        return await request("actor_pools", {}, "16")


def update_actor_pools(token: str, user_id: str, timeout: int, path: Path, dry_run: bool) -> int:
    """抓取這個帳號看得到的卡池並合併進既有檔案，回傳卡池數。"""
    response = asyncio.run(request_actor_pools(token, user_id, timeout))
    if not isinstance(response.get("actor_pools"), list) or not response["actor_pools"]:
        raise UpdateError("卡池回應缺少卡池清單。")
    now = datetime.now(UTC)
    try:
        pools, _ = actor_pools.merge_pools(actor_pools.load_pools(path), [response], now)
    except (KeyError, TypeError, ValueError) as error:
        raise UpdateError(f"卡池資料格式不完整：{error}") from None
    if not dry_run:
        write_json_atomic(path, actor_pools.build_payload(pools, now))
    return len(pools)


async def request_city_sites(
    request: GameRequest,
    city_items: list[dict[str, Any]],
    mode: str,
    delay: float,
) -> dict[str, Any]:
    """逐城查詢 city_sites。預設只抓可進入的城市，避免 271 次呼叫。"""
    if mode == "all":
        targets = [city for city in city_items if isinstance(city, dict) and city.get("id") is not None]
    else:
        targets = [
            city
            for city in city_items
            if isinstance(city, dict)
            and city.get("id") is not None
            and (city.get("movable") or city.get("visitable"))
        ]

    sites: dict[str, Any] = {}
    failed: list[int] = []
    ref = 100
    for index, city in enumerate(targets, start=1):
        city_id = city["id"]
        ref += 1
        try:
            response = await request("city_sites", {"city_id": city_id}, str(ref))
            if not isinstance(response.get("sites"), list):
                raise UpdateError("城內地點回應缺少地點清單。")
        except (UpdateError, asyncio.TimeoutError, json.JSONDecodeError):
            failed.append(city_id)
        else:
            sites[str(city_id)] = response
        if index % 25 == 0:
            print(f"  城內地點進度：{index} / {len(targets)}")
        if delay > 0:
            await asyncio.sleep(delay)

    return {"mode": mode, "requested": len(targets), "failed": failed, "sites": sites}


def parse_city_site_accounts(raw: str) -> dict[str, list[int]]:
    try:
        accounts = json.loads(raw or "{}")
    except json.JSONDecodeError:
        raise UpdateError("RF_CITY_SITE_ACCOUNTS 必須是 JSON 物件。") from None
    if not isinstance(accounts, dict):
        raise UpdateError("RF_CITY_SITE_ACCOUNTS 必須是 JSON 物件。")
    for prefix, city_ids in accounts.items():
        if not re.fullmatch(r"RF_[A-Z0-9_]+", prefix):
            raise UpdateError("補抓帳號的環境變數前綴必須以 RF_ 開頭，並使用大寫英數或底線。")
        if not isinstance(city_ids, list) or not city_ids or not all(
            type(city_id) is int and city_id > 0 for city_id in city_ids
        ):
            raise UpdateError("每個補抓帳號都必須指定至少一個正整數城鎮 ID。")
    return accounts


async def request_account_city_sites(
    token: str, user_id: str, timeout: int, cities: list[dict[str, Any]], delay: float
) -> dict[str, Any]:
    async with game_channel(token, user_id, timeout) as request:
        return await request_city_sites(request, cities, "all", delay)


async def supplement_city_sites(
    snapshot: dict[str, Any],
    cities: list[dict[str, Any]],
    accounts: dict[str, list[int]],
    timeout: int,
    delay: float,
) -> None:
    sites = snapshot["sites"]
    failed = set(snapshot["failed"])
    city_by_id = {city["id"]: city for city in cities}
    for prefix, city_ids in accounts.items():
        targets = [
            city_by_id[city_id]
            for city_id in dict.fromkeys(city_ids)
            if city_id in city_by_id and str(city_id) not in sites
        ]
        if not targets:
            continue
        failed.update(city["id"] for city in targets)
        email = os.environ.get(f"{prefix}_EMAIL")
        password = os.environ.get(f"{prefix}_PASSWORD")
        if not email or not password:
            print(f"  略過補抓帳號 {prefix}，缺少 {prefix}_EMAIL 或 {prefix}_PASSWORD。")
            continue
        try:
            token, user_id = login(email, password, timeout)
            result = await request_account_city_sites(token, user_id, timeout, targets, delay)
        except (UpdateError, requests.RequestException, websockets.WebSocketException, OSError, ValueError) as error:
            print(f"  補抓帳號 {prefix} 連線或登入失敗（{type(error).__name__}）。")
            continue
        sites.update(result["sites"])
        failed.difference_update(city["id"] for city in targets if str(city["id"]) in result["sites"])
        print(f"  補抓帳號 {prefix}：取得 {len(result['sites'])} / {len(targets)} 座城鎮的地點。")

    snapshot["failed"] = sorted(failed)
    snapshot["requested"] = len(sites) + len(failed)


def validate_snapshots(nations: dict[str, Any], cities: dict[str, Any]) -> None:
    nation_items = nations.get("nations")
    city_items = cities.get("cities")
    if not isinstance(nation_items, list) or len(nation_items) < 3:
        raise UpdateError("國策資料格式不完整，已取消更新。")
    if not isinstance(nations.get("diplomatic_strategies"), list) or not isinstance(nations.get("general_strategies"), list):
        raise UpdateError("國策策略資料格式不完整，已取消更新。")
    if not isinstance(city_items, list) or len(city_items) < 10:
        raise UpdateError("城鎮資料格式不完整，已取消更新。")
    if not all(
        isinstance(item, dict) and item.get("id") is not None and item.get("name")
        for item in nation_items
    ):
        raise UpdateError("國策資料缺少必要欄位，已取消更新。")
    if not all(
        isinstance(item, dict) and item.get("id") is not None and item.get("name")
        for item in city_items
    ):
        raise UpdateError("城鎮資料缺少必要欄位，已取消更新。")


def validate_city_sites(city_sites: dict[str, Any]) -> None:
    sites = city_sites.get("sites")
    if not isinstance(sites, dict) or not sites:
        raise UpdateError("城內地點資料為空，已取消更新。")
    if not all(isinstance(value, dict) for value in sites.values()):
        raise UpdateError("城內地點資料格式不完整，已取消更新。")
    requested = city_sites.get("requested") or 0
    if requested and len(sites) < requested * 0.5:
        raise UpdateError("城內地點資料缺漏過半，已取消更新。")


def write_json_atomic(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=path.parent, delete=False, suffix=".tmp") as file:
        json.dump(payload, file, ensure_ascii=False, indent=2)
        file.write("\n")
        temp_path = Path(file.name)
    temp_path.replace(path)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="更新 RF 國策與城鎮公開資料")
    parser.add_argument("--dry-run", action="store_true", help="只抓取與驗證資料，不寫入檔案")
    parser.add_argument("--timeout", type=int, default=25, help="HTTP 與 WebSocket 單次逾時秒數")
    parser.add_argument("--output-root", type=Path, default=PROJECT_ROOT)
    parser.add_argument(
        "--city-sites",
        choices=("off", "visitable", "all"),
        default="visitable",
        help="是否逐城抓取城內地點：off 不抓；visitable 只抓可進入城市（預設）；all 抓全部（呼叫次數最多）",
    )
    parser.add_argument(
        "--city-sites-delay",
        type=float,
        default=0.35,
        help="逐城查詢之間的間隔秒數，避免對伺服器造成瞬間壓力",
    )
    parser.add_argument("--pools-only", action="store_true", help="只更新卡池，不動國策與城鎮資料")
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    load_local_env(PROJECT_ROOT / ".env")
    accounts = parse_city_site_accounts(os.environ.get("RF_CITY_SITE_ACCOUNTS", "")) if args.city_sites != "off" else {}
    email = os.environ.get("RF_EMAIL") or os.environ.get("RF_ACCOUNT_EMAIL")
    password = os.environ.get("RF_PASSWORD") or os.environ.get("RF_ACCOUNT_PASSWORD")
    if not email or not password:
        raise UpdateError("請在環境變數或專案根目錄的 .env 設定 RF_EMAIL 和 RF_PASSWORD。")

    token, user_id = login(email, password, args.timeout)
    pools_path = args.output_root / "return_data_example" / actor_pools.POOLS_PATH.name
    if args.pools_only:
        count = update_actor_pools(token, user_id, args.timeout, pools_path, args.dry_run)
        print(f"{'驗證成功' if args.dry_run else '更新完成'}：{count} 個卡池。")
        return 0

    nations, cities, city_sites = asyncio.run(
        request_snapshot(
            token,
            user_id,
            args.timeout,
            city_sites_mode=args.city_sites,
            city_sites_delay=args.city_sites_delay,
        )
    )
    validate_snapshots(nations, cities)
    if city_sites is not None:
        if accounts:
            asyncio.run(supplement_city_sites(
                city_sites, cities["cities"], accounts, args.timeout, args.city_sites_delay
            ))
        validate_city_sites(city_sites)
        if city_sites["failed"]:
            failed_ids = ", ".join(str(city_id) for city_id in city_sites["failed"])
            print(f"  城內地點查詢失敗的城鎮 ID：{failed_ids}。")

    site_summary = f"、{len(city_sites['sites'])} 座城市的地點" if city_sites is not None else ""

    # 卡池是附加資料，抓不到就沿用舊檔，不影響國策與城鎮更新
    try:
        site_summary += f"、{update_actor_pools(token, user_id, args.timeout, pools_path, args.dry_run)} 個卡池"
    except (UpdateError, asyncio.TimeoutError, websockets.WebSocketException, OSError, ValueError) as error:
        print(f"  卡池更新失敗，沿用舊資料（{type(error).__name__}）。")

    if args.dry_run:
        print(f"驗證成功：{len(nations['nations'])} 個陣營、{len(cities['cities'])} 個城鎮{site_summary}。")
        return 0

    updated_at = datetime.now(UTC).isoformat()
    root = args.output_root
    data_dir = root / "return_data_example"
    # 寫檔前先和舊快照比對；比對失敗不影響資料更新本身
    try:
        changes = changelog.diff_nations(changelog.load_json(data_dir / "nation.json"), nations, changelog.today())
        changes += changelog.diff_cities(
            changelog.load_json(data_dir / "cities.json"),
            cities,
            changelog.load_json(data_dir / "city_sites.json"),
            city_sites,
        )
    except Exception as error:  # noqa: BLE001
        print(f"  變動比對失敗，略過更新紀錄：{error}")
        changes = []

    write_json_atomic(root / "return_data_example" / "nation.json", nations)
    write_json_atomic(root / "return_data_example" / "cities.json", {"cities": cities["cities"]})

    datasets = {"nations": "available", "cities": "available"}
    counts = {"nations": len(nations["nations"]), "cities": len(cities["cities"])}
    if city_sites is not None:
        write_json_atomic(root / "return_data_example" / "city_sites.json", city_sites)
        datasets["city_sites"] = "available"
        counts["city_sites"] = len(city_sites["sites"])

    write_json_atomic(
        root / "return_data_example" / "update_metadata.json",
        {"updated_at": updated_at, "datasets": datasets, "counts": counts},
    )
    if changelog.record_changes(changes, path=data_dir / "changelog.json"):
        print(f"  已記錄 {len(changes)} 項變動到 changelog.json。")
    print(f"更新完成：{len(nations['nations'])} 個陣營、{len(cities['cities'])} 個城鎮{site_summary}。")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except UpdateError as error:
        print(f"資料更新失敗：{error}")
        raise SystemExit(1)
    except (requests.RequestException, websockets.WebSocketException, OSError, ValueError) as error:
        print(f"資料更新失敗（{type(error).__name__}）。")
        raise SystemExit(1)
