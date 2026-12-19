"""Start the foragent CLI for the bridge tests, optionally with a test clock. Tests only.

FORAGENT_TEST_CLOCK holds JSON such as {"scale": 0.01, "random": 0}. It is read here,
never by the package: the CLI offers no way to change the bridge's clock. `scale`
shrinks the request lifetimes and retry waits (not the cancellation, drain, DELETE
or exit bounds, which stay in real time); `random` fixes the jitter source. When
FORAGENT_TEST_REDIRECT_LOG is set, the sign-in redirect spy of `spy_cli.py` is installed too.
"""

from __future__ import annotations

import json
import os
import sys

from foragent_mcp import bridge, cli

if os.environ.get("FORAGENT_TEST_REDIRECT_LOG"):
    import spy_cli  # noqa: F401  (installs the sign-in redirect spy, as `spy_cli.py` does)

_options = json.loads(os.environ.get("FORAGENT_TEST_CLOCK") or "{}")
if _options and hasattr(bridge, "Clock"):
    _fixed = _options.get("random")
    bridge.CLOCK = bridge.Clock(
        scale=float(_options.get("scale", 1.0)),
        random_source=(lambda: float(_fixed)) if _fixed is not None else None,
    )

if __name__ == "__main__":
    cli.main(sys.argv[1:])
