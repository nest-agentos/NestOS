"""Expose public Reddit listing HTML to the loopback Rust service."""

import re
import threading
from urllib.parse import parse_qs, urlsplit

_CAPTURE = threading.local()
_WORK = threading.BoundedSemaphore(2)
_HOST = "https://www.reddit.com"
_COMMUNITY = re.compile(r"[a-zA-Z0-9_]{2,21}")
_FEED = re.compile(r"/r/[a-zA-Z0-9_]{2,21}/(?:new/)?")
_MORE = "/svc/shreddit/community-more-posts/new/"


def listing_path(raw):
    if not raw or len(raw) > 4096 or any(ord(c) < 33 for c in raw):
        return None
    address = urlsplit(raw)
    if address.scheme or address.netloc or address.fragment:
        return None
    if _FEED.fullmatch(address.path) and not address.query:
        return address.path
    if address.path != _MORE:
        return None
    filters = parse_qs(address.query)
    names, cursors = filters.get("name", []), filters.get("after", [])
    if len(names) == len(cursors) == 1 and _COMMUNITY.fullmatch(names[0]):
        return raw if re.fullmatch(r"[a-zA-Z0-9+/=_-]{1,128}", cursors[0]) else None
    return None


def capture_page(body, address):
    state = getattr(_CAPTURE, "state", None)
    if state is None:
        return
    location = urlsplit(address)
    if location.hostname != "www.reddit.com" or location.path.lower() != state["path"].lower():
        return
    marker_count = body.lower().count(b"<shreddit-post ")
    if marker_count > state["count"]:
        state.update(body=body, count=marker_count)


def read_listing(fetch, path):
    _CAPTURE.state = {"path": urlsplit(path).path, "body": None, "count": 0}
    try:
        fetch.fetch(_HOST + path)
        return _CAPTURE.state["body"]
    finally:
        del _CAPTURE.state


def install_listing(server):
    fetch = server.fetch
    original = fetch.page_text

    def page_text(body, address, charset):
        capture_page(body, address)
        return original(body, address, charset)

    class ListingHandler(server.Handler):
        def do_GET(self):
            route = urlsplit(self.path)
            if route.path != "/reddit-html":
                return super().do_GET()
            try:
                paths = parse_qs(route.query, max_num_fields=2).get("path", [])
                path = listing_path(paths[0]) if len(paths) == 1 else None
            except ValueError:
                path = None
            if not path:
                return self.reply(400)
            if not _WORK.acquire(blocking=False):
                return self.reply(503)
            try:
                body = read_listing(fetch, path)
                return self.reply(200, body) if body else self.reply(422)
            except fetch.Unreadable:
                return self.reply(502)
            finally:
                _WORK.release()

        def reply(self, status, body=b""):
            self.send_response(status)
            self.send_header("Content-Type", "text/html")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            if body:
                self.wfile.write(body)

    fetch.page_text = page_text
    server.Handler = ListingHandler
