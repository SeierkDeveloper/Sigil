"""What the client hands back. Field names are Python's; `as_dict()` gives the JavaScript SDK's names."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Optional


class SigilError(Exception):
    """A call to the vault failed. `code` is short and stable (for example "no_memory", "remember_off", "network")."""

    def __init__(self, message: str, status: int = 0, code: str = "error", from_server: bool = False) -> None:
        super().__init__(message)
        self.message = message
        self.status = status
        self.code = code
        #: True when the message is the server's own words. Do not hand those to a model as they are.
        self.from_server = from_server


@dataclass(frozen=True)
class Folder:
    id: str
    name: str
    memories: int
    kind: Optional[str] = None
    protected: bool = False

    def as_dict(self) -> dict:
        out: dict[str, Any] = {"id": self.id, "name": self.name, "memories": self.memories}
        if self.kind:
            out["kind"] = self.kind
        if self.protected:
            out["protected"] = True
        return out


@dataclass(frozen=True)
class Head:
    """Title, tags and first lines of one memory, decrypted and masked."""

    id: str
    folder_id: str
    folder: str
    title: str
    tags: list[str]
    snippet: str
    source: dict
    created_at: str
    edited_at: str
    expires_at: Optional[str] = None

    # The names search reads.
    @property
    def editedAt(self) -> str:  # noqa: N802
        return self.edited_at

    @property
    def text(self) -> str:
        return self.snippet


@dataclass(frozen=True)
class SearchResult:
    id: str
    title: str
    folder: str
    tags: list[str]
    snippet: str
    edited_at: str
    #: How the memory matched. Always "words" here: search by meaning runs in the vault.
    match: str = "words"

    def as_dict(self) -> dict:
        return {"id": self.id, "title": self.title, "folder": self.folder, "tags": self.tags, "snippet": self.snippet, "editedAt": self.edited_at, "match": self.match}


@dataclass(frozen=True)
class Memory:
    id: str
    title: str
    folder: str
    tags: list[str]
    #: Where it came from, in words: "Remembered by Tutor", "Imported from ChatGPT"...
    source: str
    created_at: str
    edited_at: str
    body: str
    #: The kind of source, for the immune system: "agent", "note", "chatgpt"...
    kind: Optional[str] = None
    #: Set when the person approved this memory after the immune system held it back.
    cleared: Optional[str] = None

    def as_dict(self) -> dict:
        out: dict[str, Any] = {
            "id": self.id,
            "title": self.title,
            "folder": self.folder,
            "tags": self.tags,
            "source": self.source,
            "createdAt": self.created_at,
            "editedAt": self.edited_at,
            "body": self.body,
        }
        if self.kind:
            out["kind"] = self.kind
        if self.cleared:
            out["cleared"] = self.cleared
        return out


@dataclass(frozen=True)
class HeldRead:
    """A read the server held back: the memories are in a protected folder and the person has not said yes yet."""

    folder_id: str
    folder: str
    memory_ids: list[str]
    request_id: str
    #: "pending" while the request waits in the person's inbox, "denied" once they said no.
    state: str


@dataclass(frozen=True)
class Withheld:
    """A memory the immune system held back for the person's review: it never reaches a model."""

    id: str
    title: str
    reasons: list[str]


@dataclass(frozen=True)
class ReadResult:
    memories: list[Memory]
    missing: list[str]
    held: list[HeldRead] = field(default_factory=list)
    withheld: list[Withheld] = field(default_factory=list)


@dataclass(frozen=True)
class AppMemory:
    """The memory of its own an app was given: one folder in the person's vault that only it writes."""

    folder_id: str
    #: The folder's name, as the person sees it in their vault.
    folder: str
    remember: bool
    recall: bool
    forget: bool

    def as_dict(self) -> dict:
        return {"folderId": self.folder_id, "folder": self.folder, "remember": self.remember, "recall": self.recall, "forget": self.forget}


@dataclass(frozen=True)
class Remembered:
    id: str
    folder: str


@dataclass(frozen=True)
class Forgotten:
    deleted: list[str]
    refused: list[str]
