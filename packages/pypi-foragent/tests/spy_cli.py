"""Run the foragent CLI with a spy on the sign-in redirect handler. Tests only.

Each redirect handler call adds one line to FORAGENT_TEST_REDIRECT_LOG. The spy
then follows the sign-in link the way a browser would, so the flow can finish
against the fake server. The tests set FORAGENT_NO_BROWSER=1, so no real browser
ever opens.
"""

from __future__ import annotations

import os
import sys
import urllib.request

import anyio

from foragent_mcp import cli
from foragent_mcp.auth import LoopbackCallbackServer

_redirect_handler = LoopbackCallbackServer.redirect_handler


def _follow(url: str) -> None:
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(url, timeout=10) as response:
            response.read()
    except OSError:
        pass


async def _spy(self: LoopbackCallbackServer, authorization_url: str) -> None:
    with open(os.environ["FORAGENT_TEST_REDIRECT_LOG"], "a", encoding="utf-8") as log:
        log.write("redirect\n")
    await _redirect_handler(self, authorization_url)
    await anyio.to_thread.run_sync(_follow, f"http://127.0.0.1:{self.port}/sign-in")


LoopbackCallbackServer.redirect_handler = _spy  # type: ignore[method-assign]

if __name__ == "__main__":
    cli.main(sys.argv[1:])
