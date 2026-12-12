"""Verify and save LabLoan's Supabase settings from a local terminal."""

import argparse
from getpass import getpass
import json
import os
from pathlib import Path
import re
import sys
from tempfile import NamedTemporaryFile
from time import time
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, Request, build_opener

PROJECT_URL = re.compile(r"https://[a-z0-9-]+\.supabase\.co/?")
SECRET_KEY = re.compile(r"sb_secret_[A-Za-z0-9_-]+|eyJ[A-Za-z0-9_.-]+")
CONFIG_LINE = re.compile(r"\s*(?:export\s+)?(?:SUPABASE_URL|SUPABASE_SECRET_KEY)\s*=")
SETUP_URL = re.compile(r"^\s*(?:export\s+)?LABLOAN_SUPABASE_PROJECT_URL\s*=\s*([^\r\n#]+)", re.MULTILINE)
GATEWAY_SETTING = re.compile(r"^\s*(?:export\s+)?LABLOAN_SUPABASE_GATEWAY_(?:URL|KEY)\s*=\s*[^\s#]", re.MULTILINE)


class DirectConnection(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def verify(url: str, secret: str) -> None:
    start = int(time() * 1000) + 10 * 60_000
    headers = {"Content-Type": "application/json", "apikey": secret}
    if secret.startswith("eyJ"):
        headers["Authorization"] = f"Bearer {secret}"
    request = Request(
        f"{url}/rest/v1/rpc/labloan_inventory",
        data=json.dumps({"p_start": start, "p_end": start + 60 * 60_000}).encode(),
        headers=headers,
        method="POST",
    )
    try:
        with build_opener(DirectConnection()).open(request, timeout=12) as response:
            items = json.load(response)
    except HTTPError as error:
        if error.code in (401, 403):
            raise ValueError("Supabase rejected the key. Use this project's server-side secret key.") from None
        if error.code == 404:
            raise ValueError("LabLoan's inventory function was not found. Run supabase/001_labloan.sql in the project SQL Editor.") from None
        raise ValueError(f"Supabase returned HTTP {error.code}. Check the project status before retrying.") from None
    except (URLError, TimeoutError, json.JSONDecodeError):
        raise ValueError("Could not read a response from Supabase. Check the project URL and status.") from None
    if not isinstance(items, list) or any(not isinstance(item, dict) or "available" not in item for item in items):
        raise ValueError("Supabase returned an unexpected inventory response.")


def save_settings(path: Path, url: str, secret: str) -> None:
    previous = path.read_text(encoding="utf-8").splitlines() if path.exists() else []
    preserved = [line for line in previous if not CONFIG_LINE.match(line)]
    preserved.extend([f"SUPABASE_URL={url}", f"SUPABASE_SECRET_KEY={secret}"])
    with NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as tmp:
        temp_path = Path(tmp.name)
        try:
            tmp.write("\n".join(preserved) + "\n")
        except OSError:
            tmp.close()
            temp_path.unlink(missing_ok=True)
            raise
    try:
        os.replace(temp_path, path)
    finally:
        temp_path.unlink(missing_ok=True)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", help="Supabase Project URL from the Connect dialog")
    args = parser.parse_args()
    if not sys.stdin.isatty() or not sys.stderr.isatty():
        print("Run this script in your own terminal so the key can be entered invisibly.", file=sys.stderr)
        return 1
    try:
        config_path = Path(__file__).resolve().with_name(".env")
        saved_config = config_path.read_text(encoding="utf-8") if config_path.exists() else ""
        if GATEWAY_SETTING.search(saved_config):
            raise ValueError("The LabLoan gateway is configured. Remove its two environment settings before switching to a direct connection.")
        saved = SETUP_URL.search(saved_config)
        default_url = (saved[1].strip().strip("'\"") if saved else "")
        if not PROJECT_URL.fullmatch(default_url):
            default_url = ""
        prompt = f"Supabase Project URL [{default_url}]: " if default_url else "Supabase Project URL: "
        url = args.url or input(prompt).strip() or default_url
        if not PROJECT_URL.fullmatch(url):
            raise ValueError("Use the HTTPS Project URL from the Supabase Connect dialog.")
        url = url.rstrip("/")
        secret = getpass("Supabase secret key (hidden): ").strip()
        if not SECRET_KEY.fullmatch(secret):
            raise ValueError("Enter the server-side secret key or legacy service_role key.")
        verify(url, secret)
        save_settings(config_path, url, secret)
    except (ValueError, OSError) as error:
        print(str(error), file=sys.stderr)
        return 1
    print("Supabase inventory verified. The private settings are saved in LabLoan's .env.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
