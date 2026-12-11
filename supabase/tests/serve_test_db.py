"""Serve a throwaway Postgres for the Worker tests (worker/test/global-setup.ts runs this).

Prints one JSON line with the admin URL, the template database name and the API role's local
password, then keeps the server running until stdin closes.
"""

from __future__ import annotations

import json
import sys

from testdb import TEST_API_PASSWORD, create_database, start_server

TEMPLATE = "access_lock_template"


def main() -> int:
    admin_url, server = start_server()
    try:
        create_database(admin_url, TEMPLATE, enable_api_login=True)
        print(json.dumps({"admin_url": admin_url, "template": TEMPLATE, "api_password": TEST_API_PASSWORD}), flush=True)
        sys.stdin.read()  # returns when the parent process closes our stdin or exits
    finally:
        if server is not None:
            server.cleanup()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
