"""Verify and save LabLoan's Supabase settings from a local terminal."""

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
    if not sys.stdin.isatty() or not sys.stderr.isatty():
        print("Run this script in your own terminal so the key can be entered invisibly.", file=sys.stderr)
        return 1
    try:
        url = input("Supabase Project URL: ").strip()
        if not PROJECT_URL.fullmatch(url):
            raise ValueError("Use the HTTPS Project URL from the Supabase Connect dialog.")
        url = url.rstrip("/")
        secret = getpass("Supabase secret key (hidden): ").strip()
        if not SECRET_KEY.fullmatch(secret):
            raise ValueError("Enter the server-side secret key or legacy service_role key.")
        verify(url, secret)
        save_settings(Path(__file__).resolve().with_name(".env"), url, secret)
    except (ValueError, OSError) as error:
        print(str(error), file=sys.stderr)
        return 1
    print("Supabase inventory verified. The private settings are saved in LabLoan's .env.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
