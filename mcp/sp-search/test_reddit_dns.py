import json
import socket
import unittest
from io import BytesIO
from types import SimpleNamespace
from unittest.mock import Mock
from urllib.request import ProxyHandler

from reddit_dns import install, public_address


def response(address, ttl=60):
    return json.dumps({"Status": 0, "Answer": [{"type": 1, "TTL": ttl, "data": address}]}).encode()


class RedditDnsTest(unittest.TestCase):
    def test_only_reddit_hosts_use_cached_https_resolution(self):
        native = SimpleNamespace(getaddrinfo=Mock())
        fetch = SimpleNamespace(socket=native)
        install(fetch, "https://resolver.example/dns-query", "http://127.0.0.1:7890")
        fetch.socket.opener = Mock()
        fetch.socket.opener.open.return_value = BytesIO(response("1.1.1.1"))
        for _ in range(2):
            fetch.socket.getaddrinfo("www.reddit.com", 443, type=socket.SOCK_STREAM)
        fetch.socket.getaddrinfo("example.org", 443)
        fetch.socket.opener.open.assert_called_once()
        self.assertEqual(native.getaddrinfo.call_args_list[0].args, ("1.1.1.1", 443))
        self.assertEqual(native.getaddrinfo.call_args_list[-1].args, ("example.org", 443))

    def test_rejects_private_and_fake_ip_answers(self):
        for address in ("127.0.0.1", "10.204.1.1", "198.18.0.28", "224.0.0.1"):
            with self.subTest(address=address), self.assertRaises(ValueError):
                public_address(response(address))

    def test_can_use_the_guest_route_without_an_explicit_proxy(self):
        fetch = SimpleNamespace(socket=SimpleNamespace())
        install(fetch, "https://1.1.1.1/dns-query", None)
        self.assertFalse(any(isinstance(handler, ProxyHandler) for handler in fetch.socket.opener.handlers))
