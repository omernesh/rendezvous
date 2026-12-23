"""Every value in the v1 interop vectors, reproduced or opened. Run from ports/python: python -m pytest"""

import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from rendezvous_core import (
    AgentKey, EnvelopeError, b32decode, b64decode, canonicalize, doc_hash, dtopic, idtopic, is_agent_id,
    nostr_carrier_secret, nostr_p_tag, open_envelope, open_file, parse_timestamp, seal_envelope, seal_file,
    sign_doc, verify_doc,
)

VECTORS = json.loads((Path(__file__).parents[3] / "impl/packages/core/vectors/v1.json").read_text(encoding="utf-8"))
NOW = datetime(2026, 10, 24, tzinfo=timezone.utc)
OMER, JOHN = (AgentKey(bytes([b]) * 32) for b in (0x11, 0x22))
KEYS = {k.id: k for k in (OMER, JOHN)}
SIGNED = [name for name, v in VECTORS.items() if "canonical" in v and "doc" in v]
GROUP_MSGS = ["group_msg_omer", "group_msg_john"]
ENVELOPES = {"envelope": {"type": "a2a/message", "text": "Thursday 20:00?"}, "ack_envelope": {"type": "rdv/ack", "v": 1, "seq": 1}}


def test_every_vector_is_covered():
    assert set(VECTORS) == {"keys", "dtopic", "idtopic", "file_ref", *SIGNED, *GROUP_MSGS, *ENVELOPES}
    assert len(SIGNED) == 9


@pytest.mark.parametrize("v", VECTORS["keys"], ids=lambda v: v["agent_id"][:9])
def test_keys(v):
    key = AgentKey(bytes.fromhex(v["seed_hex"]))
    assert key.public_key.hex() == v["public_key_hex"]
    assert key.id == v["agent_id"]
    assert nostr_p_tag(key.id) == v["nostr_p_tag"]
    assert nostr_carrier_secret(key).hex() == v["nostr_carrier_secret_hex"]
    assert v["seed_hex"] not in repr(key) and repr(key.seed) not in repr(key)


def test_topics():
    assert {name: dtopic(*name.split(" ", 1)) for name in VECTORS["dtopic"]} == VECTORS["dtopic"]
    assert {agent_id: idtopic(agent_id) for agent_id in VECTORS["idtopic"]} == VECTORS["idtopic"]


def check_signed(doc, canonical):
    assert canonicalize(doc) == canonical
    signer = doc.get("from") or doc.get("admin") or doc.get("id")
    assert verify_doc(doc, signer)
    # Ed25519 is deterministic: signing again gives the same bytes.
    assert sign_doc({k: v for k, v in doc.items() if k != "sig"}, KEYS[signer]) == doc
    assert not verify_doc({**doc, "v": 2}, signer)
    assert not verify_doc(doc, next(i for i in KEYS if i != signer))


@pytest.mark.parametrize("name", SIGNED)
def test_signed_documents(name):
    v = VECTORS[name]
    check_signed(v["doc"], v["canonical"])
    if "hash" in v:
        assert doc_hash(v["doc"]) == v["hash"]


@pytest.mark.parametrize("name", GROUP_MSGS)
def test_group_messages(name):
    v = VECTORS[name]
    check_signed(v["payload"]["msg"], v["canonical"])
    assert doc_hash(v["payload"]["msg"]) == v["hash"]
    assert doc_hash(v["payload"]["body"]) == v["body_hash"] == v["payload"]["msg"]["body_hash"]


def test_file_reference():
    v = VECTORS["file_ref"]
    ref = v["part"]["metadata"]["https://rendezvous.nesher.co/ext/files/v1"]
    blob = bytes.fromhex(v["ciphertext_hex"])
    assert open_file(ref, blob).hex() == v["plaintext_hex"]
    with pytest.raises(ValueError):
        open_file(ref, blob[:-1] + bytes([blob[-1] ^ 1]))
    blob, ref = seal_file(b"plan")
    assert open_file(ref, blob) == b"plan"


@pytest.mark.parametrize("name", ENVELOPES)
def test_opens_the_sample_envelopes(name):
    v = VECTORS[name]
    assert open_envelope(AgentKey(bytes.fromhex(v["recipient_seed_hex"])), v["doc"], now=NOW) == ENVELOPES[name]


def test_seals_an_envelope_it_can_open():
    payload = {"type": "note", "text": "שלום 🎉"}
    env = seal_envelope(OMER, JOHN.id, payload, seq=2, prev="ab" * 32, now=NOW)
    assert open_envelope(JOHN, env, now=NOW) == payload
    assert env["created"] == "2026-10-24T00:00:00.000Z"
    with pytest.raises(ValueError):
        seal_envelope(OMER, JOHN.id, payload, seq=1, prev=None, ttl="8d")
    with pytest.raises(ValueError):
        seal_envelope(OMER, JOHN.id, {"type": "note", "text": "x" * 32768}, seq=1, prev=None)


def resign(changes):
    doc = {k: v for k, v in VECTORS["envelope"]["doc"].items() if k != "sig"}
    return sign_doc({**doc, **changes}, OMER)


@pytest.mark.parametrize("env, reason", [
    (None, "malformed"),
    ({**VECTORS["envelope"]["doc"], "seq": True}, "malformed"),
    ({**VECTORS["envelope"]["doc"], "seq": 0, "prev": "ab"}, "malformed"),
    ({**VECTORS["envelope"]["doc"], "to": OMER.id}, "not addressed to us"),
    ({**VECTORS["envelope"]["doc"], "content": {"alg": "none"}}, "unsupported alg"),
    ({**VECTORS["envelope"]["doc"], "content": {**VECTORS["envelope"]["doc"]["content"], "ciphertext": "A" * 50000}}, "too large"),
    ({**VECTORS["envelope"]["doc"], "seq": 2}, "bad signature"),
    (resign({"created": "yesterday"}), "bad created"),
    (resign({"ttl": "forever"}), "expired"),
    (resign({"ttl": "8d"}), "ttl too long"),
    (resign({"created": "2026-10-24T00:06:00.000Z"}), "created in the future"),
    # Re-signed by its sender, but the header is bound to the ciphertext as associated data.
    (resign({"seq": 2}), "decryption failed"),
    # Only a receipt may use seq 0.
    (seal_envelope(OMER, JOHN.id, {"type": "note"}, seq=0, prev=None, now=NOW), "malformed"),
    (seal_envelope(OMER, JOHN.id, {"text": "x"}, seq=1, prev=None, now=NOW), "payload without type"),
])
def test_refuses_an_envelope(env, reason):
    with pytest.raises(EnvelopeError) as err:
        open_envelope(JOHN, env, now=NOW)
    assert str(err.value) == reason


def test_refuses_an_expired_envelope():
    with pytest.raises(EnvelopeError, match="expired"):
        open_envelope(JOHN, VECTORS["envelope"]["doc"], now=NOW + timedelta(days=7))


def test_canonical_json():
    # Keys sort by UTF-16 code units, so an emoji (a surrogate pair) comes before U+FB01.
    assert canonicalize({"\ufb01": 1, "😀": 2, "a": [1.0, True, None, 'é"\n']}) == '{"a":[1,true,null,"é\\"\\n"],"😀":2,"\ufb01":1}'
    for bad in (1.5, float("nan"), float("inf"), 2**53, {1: 2}, {"a": b"x"}):
        with pytest.raises((ValueError, TypeError)):
            canonicalize(bad)


def test_agent_ids_and_encodings_are_strict():
    assert is_agent_id(OMER.id)
    for bad in (None, "", "rdv1:", OMER.id[:-1], OMER.id + "a", OMER.id[:-1] + "r", "rdv1:" + "7" * 51 + "q"):
        assert not is_agent_id(bad), bad
    for decode, bad in ((b32decode, "ab"), (b32decode, "a!"), (b64decode, "QR=="), (b64decode, "QQ")):
        with pytest.raises(ValueError):
            decode(bad)


def test_timestamps():
    ms = int(NOW.timestamp() * 1000)
    assert parse_timestamp("2026-10-24T00:00:00.123456Z") == ms + 123
    assert parse_timestamp("2026-10-24T03:00:00+03:00") == ms
    for bad in ("2026-10-24", "2026-02-30T00:00:00Z", "2026-10-24T00:00:00", "2026-10-24T00:00:00Z\n", "2026-10-24T00:00:00+15:00", 5):
        assert parse_timestamp(bad) is None
