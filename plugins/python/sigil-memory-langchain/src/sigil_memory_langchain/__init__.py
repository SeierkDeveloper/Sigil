"""Sigil for LangChain and LangGraph: what your app learns about each user, kept
encrypted in that user's own Sigil vault.

    from sigil_memory import SigilClient
    from sigil_memory_langchain import SigilStore, SigilRetriever, sigil_tools

    sigil = SigilClient("https://sigilvault.fun", app_key, app_name="Tutor")
    graph = builder.compile(store=SigilStore(sigil))   # LangGraph long-term memory
    retriever = SigilRetriever(sigil, k=5)             # memories as Documents
    tools = sigil_tools(sigil)                         # remember, recall, forget
"""

from typing import Any

from .retriever import SigilRetriever, to_document
from .tools import sigil_tools

__version__ = "0.1.0"
__all__ = ["SigilRetriever", "SigilStore", "sigil_tools", "to_document"]


def __getattr__(name: str) -> Any:
    # The store needs LangGraph (pip install "sigil-memory-langchain[langgraph]").
    if name == "SigilStore":
        from .store import SigilStore

        return SigilStore
    raise AttributeError(name)
