import os
import sys
from pathlib import Path

import server
from markdown_tables import install


if __name__ == "__main__":
    directory = Path(__file__).resolve().parent
    server.SEARXNG = str(directory / "searxng")
    os.environ["SEARXNG_SETTINGS_PATH"] = str(directory / "settings.yml")
    os.environ["GRANIAN_INTERFACE"] = "wsgi"
    server.HTTP_PORT = int(os.environ.get("SP_SEARCH_HTTP_PORT", server.HTTP_PORT))
    install(server.fetch)
    if endpoint := os.environ.get("SP_SEARCH_REDDIT_DOH_URL"):
        from reddit_dns import install as install_reddit_dns

        install_reddit_dns(server.fetch, endpoint, os.environ.get("HTTPS_PROXY"))
    sys.argv[1:] = ["--http"]
    server.main()
