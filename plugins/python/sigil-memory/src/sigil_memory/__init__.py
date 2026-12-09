"""Memory for any app, kept in each person's own Sigil vault.

    from sigil_memory import SigilClient

    sigil = SigilClient("https://sigil.example", app_key, app_name="Tutor")
    sigil.remember("Learning Spanish, prefers short lessons.")
    context = sigil.context("plan today's lesson")

What the app remembers is encrypted here, with the key of a folder in the
person's vault that only this app writes, before it is sent. The server stores
ciphertext. The person reads, edits and deletes every memory in their vault,
every read and write is in their read log, and one click cuts the app off.
"""

from .aio import AsyncSigilClient
from .client import HttpRequest, HttpResponse, SigilClient, Transport, app_scores, format_context, urllib_transport
from .keys import AppKeyError, parse_app_key
from .types import AppMemory, Folder, Forgotten, Head, HeldRead, Memory, ReadResult, Remembered, SearchResult, SigilError, Withheld

__version__ = "0.1.0"

__all__ = [
    "AppKeyError",
    "AppMemory",
    "AsyncSigilClient",
    "Folder",
    "Forgotten",
    "Head",
    "HeldRead",
    "HttpRequest",
    "HttpResponse",
    "Memory",
    "ReadResult",
    "Remembered",
    "SearchResult",
    "SigilClient",
    "SigilError",
    "Transport",
    "Withheld",
    "app_scores",
    "format_context",
    "parse_app_key",
    "urllib_transport",
]
