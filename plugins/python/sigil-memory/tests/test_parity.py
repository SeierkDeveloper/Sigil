"""The Python SDK against the JavaScript core, both ways.

js-vectors.json is made by the JavaScript core (plugins/parity/run.mjs make).
Every case in it is opened or repeated here and must come out the same. Then
this side makes envelopes, grants, folders, memories, a remembered memory and
a sealed suggestion, and the JavaScript core opens and checks them (run.mjs
verify), when Node and the repository's packages are there.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from dataclasses import asdict
from pathlib import Path

import pytest

from sigil_memory import SigilClient, format_context
from sigil_memory import _js
from sigil_memory.box import app_box_tag, open_sealed_json, xchacha20poly1305_decrypt, xchacha20poly1305_encrypt
from sigil_memory.client import HttpRequest, HttpResponse
from sigil_memory.crypto import DecryptError, decrypt_bytes, decrypt_json, encrypt_bytes, encrypt_json, hkdf
from sigil_memory.inbox import clean_proposal, proposal_context, seal_proposal
from sigil_memory.immune import cleared_hash, is_held, neutralise, reasons, scan_text, strip_hidden
from sigil_memory.keys import AAD, AppKeyError, app_keys, format_app_key, parse_app_key, token_hash
from sigil_memory.protect import redact
from sigil_memory.search import search, tokenize
from sigil_memory.vault import build_memory, clean_expiry, clean_tags, decrypt_memory, encrypt_memory, folder_meta, make_snippet, open_folder_with_raw, open_grant, source_label, wrap_grant

HERE = Path(__file__).parent
ROOT = HERE.parents[3]
V = json.loads((HERE / "fixtures" / "js-vectors.json").read_text(encoding="utf-8"))


def h(text: str) -> bytes:
    return bytes.fromhex(text)


# ---------------------------------------------------------------- keys and envelopes


@pytest.mark.parametrize("k", V["appKeys"], ids=lambda k: k["appId"])
def test_app_keys(k):
    parts = parse_app_key(k["appKey"])
    assert parts.app_id == k["appId"]
    assert parts.secret.hex() == k["secret"]
    keys = app_keys(parts.secret)
    assert keys.auth_token == k["authToken"]
    assert keys.wrap_key.hex() == k["wrapKey"]
    assert token_hash(keys.auth_token) == k["tokenHash"]
    assert app_box_tag(parts.secret, "A" * 43) == k["boxTag"]


@pytest.mark.parametrize("bad", V["badAppKeys"])
def test_bad_app_keys(bad):
    with pytest.raises(AppKeyError):
        parse_app_key(bad)


@pytest.mark.parametrize("v", V["hkdf"], ids=lambda v: v["info"])
def test_hkdf(v):
    assert hkdf(h(v["secret"]), v["info"]).hex() == v["out"]
    assert hkdf(h(v["secret"]), v["info"], 16).hex() == v["out16"]


@pytest.mark.parametrize("e", V["envelopes"], ids=lambda e: e["aad"])
def test_envelopes(e):
    assert decrypt_bytes(h(e["key"]), e["envelope"], e["aad"]).hex() == e["plaintext"]
    with pytest.raises(DecryptError):
        decrypt_bytes(h(e["key"]), e["envelope"], e["aad"] + "x")
    with pytest.raises(DecryptError):
        decrypt_bytes(os.urandom(32), e["envelope"], e["aad"])


@pytest.mark.parametrize("e", V["jsonEnvelopes"], ids=range(len(V["jsonEnvelopes"])))
def test_json_envelopes(e):
    assert decrypt_json(h(e["key"]), e["envelope"], e["aad"]) == e["value"]
    # The same value written here is the same bytes JSON.stringify writes.
    again = encrypt_json(h(e["key"]), e["value"], e["aad"])
    assert decrypt_json(h(e["key"]), again, e["aad"]) == e["value"]


def test_json_is_written_as_javascript_writes_it():
    for e in V["jsonEnvelopes"]:
        plain = decrypt_bytes(h(e["key"]), e["envelope"], e["aad"])
        assert _js.utf8(_js.json_dumps(e["value"])) == plain


# ---------------------------------------------------------------- grants, folders, memories


@pytest.mark.parametrize("f", V["folders"], ids=lambda f: f["id"])
def test_grants_and_folders(f):
    app = parse_app_key(V["app"]["key"])
    raw = open_grant(app.app_id, app_keys(app.secret).wrap_key, f["id"], f["wrappedKey"])
    assert raw.hex() == f["raw"]
    opened = open_folder_with_raw(f["id"], f["meta"], raw)
    assert (opened.name, opened.kind, opened.protect, opened.redact) == (f["name"], f["kind"], f["protect"], f["redact"])
    with pytest.raises(DecryptError):
        open_grant(app.app_id + "x", app_keys(app.secret).wrap_key, f["id"], f["wrappedKey"])


def _folder(folder_id):
    f = next(f for f in V["folders"] if f["id"] == folder_id)
    return open_folder_with_raw(f["id"], f["meta"], h(f["raw"]))


@pytest.mark.parametrize("m", V["memories"], ids=lambda m: m["id"])
def test_memories(m):
    folder = _folder(m["folderId"])
    assert decrypt_memory(folder, m["stored"]) == m["opened"]
    assert build_memory(m["draft"], m["folderId"], m["id"], m["now"]) == m["built"]
    assert source_label(m["built"]["source"]) == m["sourceLabel"]
    with pytest.raises(DecryptError):
        decrypt_memory(folder, {**m["stored"], "id": m["stored"]["id"] + "x"})


@pytest.mark.parametrize("s", V["snippets"], ids=range(len(V["snippets"])))
def test_snippets(s):
    assert make_snippet(s["body"]) == s["snippet"]


@pytest.mark.parametrize("t", V["tags"], ids=range(len(V["tags"])))
def test_tags(t):
    assert clean_tags(t["input"]) == t["tags"]


@pytest.mark.parametrize("e", V["expiry"], ids=lambda e: e["input"])
def test_expiry(e):
    assert clean_expiry(e["input"]) == e["out"]


def test_sealed_suggestion_from_javascript():
    p = V["proposal"]
    opened = open_sealed_json(h(p["secret"]), p["sealed"], proposal_context(p["id"], p["appId"]))
    assert opened == p["payload"]
    with pytest.raises(DecryptError):
        open_sealed_json(h(p["secret"]), p["sealed"], proposal_context(p["id"], p["appId"] + "x"))


def test_proposal_cleaned_the_same():
    p = V["proposal"]
    draft = {"title": "  A   title ", "body": "Line one\r\nLine two 😀 ", "tags": ["Ideas"], "folder": " Notes ", "url": "https://Example.com"}
    assert clean_proposal(draft, "sdk", p["payload"]["createdAt"]) == p["payload"]


def test_xchacha20poly1305_known_answer():
    # draft-irtf-cfrg-xchacha-03, appendix A.3.1.
    key = h("808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f")
    nonce = h("404142434445464748494a4b4c4d4e4f5051525354555657")
    aad = h("50515253c0c1c2c3c4c5c6c7")
    plain = b"Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it."
    ct = xchacha20poly1305_encrypt(key, nonce, plain, aad)
    assert ct.hex() == (
        "bd6d179d3e83d43b9576579493c0e939572a1700252bfaccbed2902c21396cbb731c7f1b0b4aa6440bf3a82f4eda7e39ae64c6708c54c216cb96b72e1213b452"
        "2f8c9ba40db5d945b11b69b982c1bb9e3f3fac2bc369488f76b2383565d3fff921f9664c97637da9768812f615c68b13b52e"
        "c0875924c1c7987947deafd8780acf49"
    )
    assert xchacha20poly1305_decrypt(key, nonce, ct, aad) == plain


# ---------------------------------------------------------------- text rules


@pytest.mark.parametrize("r", V["redaction"], ids=range(len(V["redaction"])))
def test_redaction(r):
    assert redact(r["input"], r["rules"]) == (r["text"], r["masked"])


@pytest.mark.parametrize("c", V["immune"], ids=range(len(V["immune"])))
def test_immune(c):
    scan = scan_text(c["text"])
    assert scan.score == c["score"]
    assert [asdict(f) for f in scan.findings] == c["findings"]
    assert reasons(scan) == c["reasons"]
    text, removed = neutralise(c["text"], scan)
    assert (text, removed) == (c["neutralised"], c["removed"])
    assert strip_hidden(c["text"]) == c["stripped"]
    assert cleared_hash(c["text"]) == c["cleared"]
    assert is_held({"title": "t", "body": c["text"], "source": {"kind": "gmail"}}) == c["held"]
    assert is_held({"title": "t", "body": c["text"], "source": {"kind": "note"}}) == c["heldTrusted"]
    assert is_held({"title": "t", "body": c["text"], "source": {"kind": "gmail"}, "cleared": c["cleared"]}) == c["heldCleared"]


@pytest.mark.parametrize("which", [0, 1], ids=["plain", "word-index"])
def test_search(which):
    s = V["searches"][which]
    for case in s["results"]:
        hits = search(s["items"], case["query"], case["limit"])
        assert [{"id": item["id"], "score": score} for item, score in hits] == case["hits"], case["query"]


@pytest.mark.parametrize("t", V["tokens"], ids=range(len(V["tokens"])))
def test_tokens(t):
    assert tokenize(t["text"]) == t["tokens"]


@pytest.mark.parametrize("c", V["contexts"], ids=range(len(V["contexts"])))
def test_format_context(c):
    assert format_context(c["memories"], c["maxChars"]) == c["out"]


# ---------------------------------------------------------------- a whole vault read through the client


def serve(state: dict, writes: list | None = None):
    """The same answers run.mjs's serve() gives, from the same state."""

    def send(req: HttpRequest) -> HttpResponse:
        path = req.url.split("/api/connector/v1/")[1]
        if path == "remember" and writes is not None:
            writes.append(req.body.decode("utf-8"))
            return HttpResponse(201, json.dumps({"saved": 1}))
        if path == "folders":
            return HttpResponse(200, json.dumps({"folders": state["folders"]}))
        if path == "index":
            memories = [{k: v for k, v in m.items() if k != "body"} for m in state["memories"]]
            return HttpResponse(200, json.dumps({"folders": state["folders"], "memories": memories, "held": []}))
        if path == "agent":
            return HttpResponse(200, json.dumps(state["agent"]))
        if path == "immune":
            return HttpResponse(200, json.dumps({"ok": True}))
        if path == "read":
            ids = list(dict.fromkeys(json.loads(req.body)["ids"]))
            found = [m for i in ids for m in state["memories"] if m["id"] == i]
            missing = [i for i in ids if not any(m["id"] == i for m in state["memories"])]
            folders = [f for f in state["folders"] if any(m["folderId"] == f["id"] for m in found)]
            return HttpResponse(200, json.dumps({"folders": folders, "memories": found, "missing": missing, "held": []}))
        return HttpResponse(404, json.dumps({"error": "Not found.", "code": "not_found"}))

    return send


@pytest.fixture(scope="module")
def scenario():
    c = V["client"]
    return c, SigilClient("https://vault.test", c["appKey"], "Tutor", transport=serve(c["state"]))


def test_client_folders(scenario):
    c, sigil = scenario
    assert [f.as_dict() for f in sigil.folders()] == c["folders"]


def test_client_heads(scenario):
    c, sigil = scenario
    assert [{"id": x.id, "folder": x.folder, "title": x.title, "tags": x.tags, "snippet": x.snippet, "editedAt": x.edited_at} for x in sigil.heads()] == c["heads"]


def test_client_search(scenario):
    c, sigil = scenario
    for case in c["searches"]:
        assert [r.as_dict() for r in sigil.search(case["query"], limit=10)] == case["results"], case["query"]


def test_client_read(scenario):
    c, sigil = scenario
    r = sigil.read([m["id"] for m in c["state"]["memories"]])
    assert [m.as_dict() for m in r.memories] == c["read"]["memories"]
    assert r.missing == c["read"]["missing"]
    assert [{"id": w.id, "title": w.title, "reasons": w.reasons} for w in r.withheld] == c["read"]["withheld"]
    assert r.withheld, "the scenario holds memories the immune system withholds"


def test_client_recall(scenario):
    c, sigil = scenario
    for case in c["recalls"]:
        assert [m.as_dict() for m in sigil.recall(case["query"], limit=5)] == case["memories"], case["query"]


def test_client_profile_and_memory(scenario):
    c, sigil = scenario
    assert sigil.profile().as_dict() == c["profile"]
    assert sigil.memory().as_dict() == c["ownMemory"]


# ---------------------------------------------------------------- what Python makes, opened by JavaScript

NODE = shutil.which("node")
RUN = ROOT / "plugins" / "parity" / "run.mjs"
HAVE_NODE = bool(NODE) and (ROOT / "node_modules" / "esbuild").exists()


def _python_made(tmp: Path) -> dict:
    made: dict = {"envelopes": [], "jsonEnvelopes": [], "appKeys": [], "grants": [], "memories": []}
    for aad in ["sigil:memory-body:abc", "sigil:folder-meta:ünï", "😀", ""]:
        key, plain = os.urandom(32), os.urandom(40)
        made["envelopes"].append({"key": key.hex(), "aad": aad, "plaintext": plain.hex(), "envelope": encrypt_bytes(key, plain, aad)})
    for value in [{"body": "Ünïcödé 😀   \"quoted\" \\ \n\x01"}, {"a": [1, 2.5, None, True], "b": "lone \ud83d"}, "just a string"]:
        key = os.urandom(32)
        made["jsonEnvelopes"].append({"key": key.hex(), "aad": "sigil:memory-head:x", "value": value, "envelope": encrypt_json(key, value, "sigil:memory-head:x")})
    for i in range(3):
        secret = os.urandom(32)
        app_id = "py" + os.urandom(6).hex()[: 6 + i * 4]
        keys = app_keys(secret)
        made["appKeys"].append({"appKey": format_app_key(app_id, secret), "appId": app_id, "authToken": keys.auth_token, "wrapKey": keys.wrap_key.hex(), "tokenHash": token_hash(keys.auth_token), "boxPublicKey": "B" * 43, "boxTag": app_box_tag(secret, "B" * 43)})
    secret = os.urandom(32)
    app_id = "pyapp0001"
    key = format_app_key(app_id, secret)
    for name, kind, guard in [("Work", None, None), ("  Ünïcödé 😀 ", "agent", None), ("Health", None, {"protect": "health", "redact": ["email", "phone"]})]:
        folder_id = "f" + os.urandom(8).hex()
        raw = os.urandom(32)
        meta = folder_meta(name, kind, guard)
        made["grants"].append(
            {
                "appKey": key,
                "folderId": folder_id,
                "raw": raw.hex(),
                "wrappedKey": wrap_grant(app_id, app_keys(secret).wrap_key, folder_id, raw),
                "meta": encrypt_json(raw, meta, AAD.folder_meta(folder_id)),
                "expect": {"name": meta["name"], "kind": kind, "protect": meta.get("protect"), "redact": meta.get("redact")},
            }
        )
    drafts = [
        {"title": "  Day job  ", "body": "Product designer.", "tags": ["Work", "work", "Design Studio"]},
        {"title": "Ünïcödé 😀 " * 40, "body": "😀" * 200, "tags": ["x" * 60, "😀" * 30]},
        {"title": "", "body": "### You\nHi\n```\ncode\n```", "expiresAt": "2027-01-02T03:04:05+02:00", "source": {"kind": "agent", "ref": "Tutor"}},
        {"title": "Photo", "body": "With a picture.", "image": {"type": "image/png", "data": "iVBORw0KGgo="}},
    ]
    for i, draft in enumerate(drafts):
        g = made["grants"][i % 2]
        folder = open_folder_with_raw(g["folderId"], g["meta"], h(g["raw"]))
        now = "2026-12-09T10:11:12.131Z"
        m = build_memory(draft, folder.id, f"pymem{i}xyz", now)
        stored = encrypt_memory(folder, m)
        made["memories"].append({"draft": draft, "folderId": folder.id, "meta": g["meta"], "raw": g["raw"], "now": now, "built": m, "stored": stored, "opened": decrypt_memory(folder, stored)})

    # A remembered memory: the same state the JavaScript client is given, written by both.
    c = V["client"]
    writes: list[str] = []
    sigil = SigilClient("https://vault.test", c["appKey"], "Tutor", transport=serve(c["state"], writes))
    inputs = [
        {"text": "  Learning Spanish.\nPrefers short lessons in the morning.  "},
        {"text": "x " * 100, "tags": ["Spanish Lessons", "spanish lessons"], "expiresAt": "2027-01-02"},
        {"text": "\n\n  " + "Ünïcödé 😀 " * 20 + "\nsecond line", "title": "  "},
        {"text": "Body", "title": " Own title "},
    ]
    for inp in inputs:
        sigil.remember(dict(inp))
    made["remembered"] = {"appKey": c["appKey"], "appName": "Tutor", "state": c["state"], "inputs": inputs, "writes": writes}

    # A sealed suggestion.
    from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
    from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

    vault_box = X25519PrivateKey.generate()
    public = vault_box.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
    draft = {"title": "  A   title ", "body": "Line one\r\nLine two 😀 ", "tags": ["Ideas"], "folder": " Notes ", "url": "https://Example.com"}
    pid = "pyproposal01"
    made["proposal"] = {"id": pid, "appId": app_id, "secret": vault_box.private_bytes_raw().hex(), "draft": draft, "sealed": seal_proposal(public, pid, app_id, clean_proposal(draft, "sdk"))}
    made["aad"] = [AAD.folder_meta("f"), AAD.memory_head("m"), AAD.memory_body("m"), AAD.app_folder_key("a", "f")]
    return made


@pytest.mark.skipif(not HAVE_NODE, reason="needs Node and the repository's node_modules")
def test_javascript_opens_what_python_made(tmp_path):
    made = _python_made(tmp_path)
    file = tmp_path / "python-made.json"
    file.write_text(_js.json_dumps(made), encoding="utf-8")
    out = subprocess.run([NODE, str(RUN), "verify", str(file)], cwd=ROOT, capture_output=True, text=True, timeout=300)
    result = json.loads(out.stdout.strip().splitlines()[-1])
    assert result["failures"] == [], result["failures"]
    assert result["checks"] >= 58
    assert out.returncode == 0
