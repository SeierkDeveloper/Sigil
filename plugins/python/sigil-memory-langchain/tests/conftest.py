import socket

import pytest


@pytest.fixture(autouse=True)
def no_network(monkeypatch):
    """Every test runs against a vault in memory: nothing may reach the network."""
    attempts = []

    def refuse(self, address, *args, **kwargs):
        attempts.append(address)
        raise OSError("no network in tests")

    monkeypatch.setattr(socket.socket, "connect", refuse)
    yield
    assert attempts == [], f"something tried to reach the network: {attempts}"
