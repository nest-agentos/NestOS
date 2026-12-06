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
    install(server.fetch)
    sys.argv[1:] = ["--http"]
    server.main()
