"""The signed, end-to-end encrypted envelope (SPEC §6.4, NOTES 1, 6).

Opening an envelope proves who sent it and that it is fresh. It does not check ``seq`` and ``prev``
against earlier envelopes: replay and order are the caller's to keep (SPEC §7).
"""

import json
import os
import re
from datetime import datetime, timezone
from typing import Any

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.hashes import SHA256
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from .encoding import MAX_SAFE_INTEGER, b64decode, b64encode, canonical_bytes, parse_timestamp
from .identity import AgentKey, is_agent_id, x25519_private, x25519_public_from_agent_id
from .sign import sign_doc, verify_doc

ALG = "x25519+aes256gcm"
ACK_TYPE = "rdv/ack"
MAX_PLAINTEXT_BYTES = 32 * 1024
MAX_CIPHERTEXT_B64 = -(-(MAX_PLAINTEXT_BYTES + 16) // 3) * 4
MAX_TTL_MS = 7 * 86_400_000
MAX_CLOCK_SKEW_MS = 5 * 60_000
_HEADER = ("v", "from", "to", "seq", "prev", "created", "ttl")
_UNIT_MS = {"s": 1_000, "m": 60_000, "h": 3_600_000, "d": 86_400_000}


class EnvelopeError(ValueError):
    """Why an envelope was not opened, in the words of the TypeScript library."""


def _ttl_ms(ttl: Any) -> int | None:
    m = re.fullmatch(r"([0-9]{1,15})([smhd])", ttl) if isinstance(ttl, str) else None
    return int(m[1]) * _UNIT_MS[m[2]] if m else None


def _epoch_ms(now: datetime | None) -> int:
    now = now or datetime.now(timezone.utc)
    if now.tzinfo is None:
        raise ValueError("now must have a time zone")
    return int(now.timestamp() * 1000)


def _derive_key(shared: bytes, epk: bytes, recipient_public: bytes) -> bytes:
    return HKDF(algorithm=SHA256(), length=32, salt=epk + recipient_public, info=b"rdv1/envelope").derive(shared)


def seal_envelope(
    sender: AgentKey, to: str, payload: dict[str, Any], *, seq: int, prev: str | None, ttl: str = "48h", now: datetime | None = None
) -> dict[str, Any]:
    ttl_ms = _ttl_ms(ttl)
    if ttl_ms is None or ttl_ms > MAX_TTL_MS:
        raise ValueError("ttl must look like 48h and be at most 7 days")
    plain = canonical_bytes(payload)
    if len(plain) > MAX_PLAINTEXT_BYTES:
        raise ValueError(f"payload is {len(plain)} bytes; an envelope carries at most {MAX_PLAINTEXT_BYTES}")
    created = datetime.fromtimestamp(_epoch_ms(now) / 1000, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    header = {"v": 1, "from": sender.id, "to": to, "seq": seq, "prev": prev, "created": created, "ttl": ttl}
    recipient = x25519_public_from_agent_id(to)
    ephemeral = X25519PrivateKey.generate()
    epk = ephemeral.public_key().public_bytes_raw()
    key = _derive_key(ephemeral.exchange(recipient), epk, recipient.public_bytes_raw())
    nonce = os.urandom(12)
    ciphertext = AESGCM(key).encrypt(nonce, plain, canonical_bytes(header))
    content = {"alg": ALG, "epk": b64encode(epk), "nonce": b64encode(nonce), "ciphertext": b64encode(ciphertext)}
    return sign_doc({**header, "content": content}, sender)


def _no_constant(name: str) -> None:
    raise ValueError(f"{name} is not JSON")


def _decrypt(recipient: AgentKey, envelope: dict[str, Any]) -> bytes:
    content = envelope["content"]
    epk = b64decode(content["epk"])
    private = x25519_private(recipient)
    key = _derive_key(private.exchange(X25519PublicKey.from_public_bytes(epk)), epk, private.public_key().public_bytes_raw())
    header = {k: envelope[k] for k in _HEADER}
    return AESGCM(key).decrypt(b64decode(content["nonce"]), b64decode(content["ciphertext"]), canonical_bytes(header))


def open_envelope(recipient: AgentKey, envelope: Any, *, now: datetime | None = None) -> dict[str, Any]:
    """The payload of ``envelope``, checked in the TypeScript library's order. Raises EnvelopeError."""
    now_ms = _epoch_ms(now)
    e = envelope
    if not isinstance(e, dict) or type(e.get("v")) is not int or e["v"] != 1 or not is_agent_id(e.get("from")):
        raise EnvelopeError("malformed")
    seq = e.get("seq")
    if type(seq) is not int or not 0 <= seq <= MAX_SAFE_INTEGER or "prev" not in e or (seq == 0 and e["prev"] is not None):
        raise EnvelopeError("malformed")
    if e.get("to") != recipient.id:
        raise EnvelopeError("not addressed to us")
    content = e.get("content")
    if not isinstance(content, dict) or content.get("alg") != ALG:
        raise EnvelopeError("unsupported alg")
    ciphertext = content.get("ciphertext")
    if not isinstance(ciphertext, str) or len(ciphertext) > MAX_CIPHERTEXT_B64:
        raise EnvelopeError("too large")
    if not verify_doc(e, e["from"]):
        raise EnvelopeError("bad signature")
    created = parse_timestamp(e.get("created"))
    if created is None:
        raise EnvelopeError("bad created")
    ttl_ms = _ttl_ms(e.get("ttl"))
    if ttl_ms is None or created + ttl_ms <= now_ms:
        raise EnvelopeError("expired")
    if ttl_ms > MAX_TTL_MS:
        raise EnvelopeError("ttl too long")
    if created > now_ms + MAX_CLOCK_SKEW_MS:
        raise EnvelopeError("created in the future")
    try:
        plain = _decrypt(recipient, e)
        payload = json.loads(plain.decode("utf-8"), parse_constant=_no_constant)
    except (InvalidTag, ValueError, KeyError, TypeError, RecursionError) as err:
        raise EnvelopeError("decryption failed") from err
    if len(plain) > MAX_PLAINTEXT_BYTES:
        raise EnvelopeError("too large")
    if not isinstance(payload, dict) or not isinstance(payload.get("type"), str):
        raise EnvelopeError("payload without type")
    if seq == 0 and payload["type"] != ACK_TYPE:  # only a receipt lives outside the chains (SPEC §6.4.2)
        raise EnvelopeError("malformed")
    return payload
