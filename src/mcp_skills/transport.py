"""The HTTP client for users' MCP servers, which only reaches public addresses in production."""

from __future__ import annotations

import asyncio
import ipaddress
import socket
from urllib.parse import urlsplit

import httpx2
from mcp.shared._httpx_utils import create_mcp_http_client

from core import settings


def _public(address: str) -> bool:
    ip = ipaddress.ip_address(address.split("%")[0])
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
        ip = ip.ipv4_mapped
    return ip.is_global and not ip.is_multicast


async def _resolve(host: str, port: int) -> list[str]:
    infos = await asyncio.get_running_loop().getaddrinfo(host, port, type=socket.SOCK_STREAM)
    # IPv4 first: the cluster may have no route for IPv6.
    infos.sort(key=lambda info: info[0] != socket.AF_INET)
    return [str(info[4][0]) for info in infos]


class PublicTransport(httpx2.AsyncBaseTransport):
    """Sends requests over HTTPS to the public address a host resolves to.

    The address that was checked is the one connected to, so a name that resolves
    differently a moment later (DNS rebinding) can't lead inside the cluster. The
    certificate is still checked against the host's name."""

    def __init__(self, inner: httpx2.AsyncBaseTransport | None = None) -> None:
        self._inner = inner or httpx2.AsyncHTTPTransport()

    async def handle_async_request(self, request: httpx2.Request) -> httpx2.Response:
        host = request.url.host
        if request.url.scheme != "https":
            raise httpx2.ConnectError("MCP servers must use HTTPS", request=request)
        try:
            addresses = await _resolve(host, request.url.port or 443)
        except OSError as e:
            raise httpx2.ConnectError(f"{host} can't be found", request=request) from e
        if not addresses or not all(_public(a) for a in addresses):
            raise httpx2.ConnectError(f"{host} isn't a public address", request=request)
        failed: httpx2.TransportError | None = None
        for address in dict.fromkeys(addresses):
            pinned = httpx2.Request(
                request.method,
                request.url.copy_with(host=address),
                headers=request.headers,  # keeps the original Host
                stream=request.stream,
                extensions={**request.extensions, "sni_hostname": host},
            )
            try:
                return await self._inner.handle_async_request(pinned)
            except (httpx2.ConnectError, httpx2.ConnectTimeout) as e:
                failed = e  # nothing was sent, so the next address may be tried
        assert failed is not None
        raise failed

    async def aclose(self) -> None:
        await self._inner.aclose()


def developing() -> bool:
    """Whether the chat UI runs on this machine, where servers may be local too."""
    host = urlsplit(settings.UI_URL).hostname or ""
    return host in ("localhost", "127.0.0.1", "::1") or host.endswith(".localhost")


def http_client(headers: dict[str, str] | None) -> httpx2.AsyncClient:
    client = create_mcp_http_client(headers=headers)
    if developing():
        return client
    return httpx2.AsyncClient(
        headers=headers, timeout=client.timeout, transport=PublicTransport(), trust_env=False
    )
