import os
import sys
from http.server import ThreadingHTTPServer
from pathlib import Path

import server
from markdown_tables import install


def loopback_server(address, handler):
    return ThreadingHTTPServer(("127.0.0.1", address[1]), handler)


if __name__ == "__main__":
    directory = Path(__file__).resolve().parent
    server.SEARXNG = str(directory / "searxng")
    os.environ["SEARXNG_SETTINGS_PATH"] = str(directory / "settings.yml")
    os.environ["GRANIAN_INTERFACE"] = "wsgi"
    server.HTTP_PORT = int(os.environ.get("SP_SEARCH_HTTP_PORT", server.HTTP_PORT))
    install(server.fetch)
    if os.environ.get("SP_SEARCH_HTTP_LOOPBACK") == "1":
        from reddit_html import install_listing

        install_listing(server)
        server.ThreadingHTTPServer = loopback_server
    sys.argv[1:] = ["--http"]
    server.main()
