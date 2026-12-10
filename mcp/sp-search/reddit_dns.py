"""Resolve Reddit fetch targets through a configured HTTPS DNS service."""

import ipaddress
import json
import socket
import threading
import time
import uuid
from urllib.parse import urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

REDDIT_HOSTS = frozenset(("www.reddit.com", "old.reddit.com", "reddit.com"))
MAX_RESPONSE = 8192


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *_):
        return None


class RedditResolver:
    def __init__(self, native, endpoint, proxy):
        url = urlsplit(endpoint)
        if url.scheme != "https" or not url.hostname or url.username or url.password or url.query or url.fragment:
            raise ValueError("REDDIT_DNS_ENDPOINT_INVALID")
        self.native = native
        self.endpoint = endpoint
        self.opener = build_opener(ProxyHandler({"https": proxy} if proxy else {}), NoRedirect())
        self.cache = {}
        self.lock = threading.Lock()

    def __getattr__(self, name):
        return getattr(self.native, name)

    def getaddrinfo(self, host, port, *args, **kwargs):
        if isinstance(host, str) and host.lower() in REDDIT_HOSTS:
            host = self.address(host.lower())
        return self.native.getaddrinfo(host, port, *args, **kwargs)

    def address(self, host):
        with self.lock:
            cached = self.cache.get(host)
            if cached and cached[1] > time.monotonic():
                return cached[0]
            address, ttl = self.lookup(host)
            self.cache[host] = (address, time.monotonic() + ttl)
            return address

    def lookup(self, host):
        start, operation_id = time.monotonic(), str(uuid.uuid4())
        request = Request(self.endpoint + "?" + urlencode({"name": host, "type": "A"}),
                          headers={"Accept": "application/dns-json"})
        try:
            with self.opener.open(request, timeout=5) as response:
                raw = response.read(MAX_RESPONSE + 1)
        except OSError as error:
            report(operation_id, start, "failure", "REDDIT_DNS_REQUEST_FAILED")
            raise socket.gaierror(socket.EAI_AGAIN, "REDDIT_DNS_REQUEST_FAILED") from error
        try:
            answer = public_address(raw)
        except (TypeError, ValueError) as error:
            report(operation_id, start, "failure", "REDDIT_DNS_RESPONSE_INVALID")
            raise socket.gaierror(socket.EAI_AGAIN, "REDDIT_DNS_RESPONSE_INVALID") from error
        report(operation_id, start, "success")
        return answer


def public_address(raw):
    if len(raw) > MAX_RESPONSE:
        raise ValueError("DNS response too large")
    reply = json.loads(raw)
    if not isinstance(reply, dict) or reply.get("Status") != 0:
        raise ValueError("DNS resolution did not succeed")
    for record in reply.get("Answer", []):
        if not isinstance(record, dict) or record.get("type") != 1:
            continue
        address = ipaddress.IPv4Address(record.get("data"))
        ttl = record.get("TTL", 0)
        if address.is_global and not address.is_multicast and isinstance(ttl, int):
            return str(address), max(0, min(ttl, 300))
    raise ValueError("DNS response has no public IPv4 address")


def report(operation_id, start, result, code=None):
    print(json.dumps({"operation": "sp-search.reddit-dns", "operationId": operation_id,
                      "phase": "lookup", "result": result, "code": code,
                      "elapsedMs": round((time.monotonic() - start) * 1000)}), flush=True)


def install(fetch, endpoint, proxy):
    fetch.socket = RedditResolver(fetch.socket, endpoint, proxy)
