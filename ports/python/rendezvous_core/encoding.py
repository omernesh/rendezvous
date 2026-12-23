"""Byte and text encodings, canonical JSON and timestamps (SPEC §4.6, NOTES 3, 4, 5, 7)."""

import base64
import hashlib
import json
import re
from datetime import datetime, timedelta, timezone
from typing import Any

MAX_SAFE_INTEGER = 2**53 - 1


def b32encode(data: bytes) -> str:
    """RFC 4648 base32, lowercase, no padding."""
    return base64.b32encode(data).decode("ascii").rstrip("=").lower()


def b32decode(text: str) -> bytes:
    if "=" in text:
        raise ValueError("base32 here has no padding")
    data = base64.b32decode(text.upper() + "=" * (-len(text) % 8))
    # b32decode ignores leftover bits; two spellings of one ID must not both pass.
    if b32encode(data) != text.lower():
        raise ValueError("non-canonical base32")
    return data


def b64encode(data: bytes) -> str:
    """Standard alphabet, padded."""
    return base64.b64encode(data).decode("ascii")


def b64decode(text: str) -> bytes:
    data = base64.b64decode(text, validate=True)
    if b64encode(data) != text:
        raise ValueError("non-canonical base64")
    return data


def canonicalize(value: Any) -> str:
    """Canonical JSON: keys sorted by UTF-16 code units, no whitespace, integers only."""
    if value is None or isinstance(value, (bool, str)):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, float) and value.is_integer():
        value = int(value)  # JSON has one number type: 1.0 is 1
    if isinstance(value, int):
        if abs(value) > MAX_SAFE_INTEGER:
            raise ValueError("canonicalize: integer out of range")
        return str(value)
    if isinstance(value, (list, tuple)):
        return "[" + ",".join(canonicalize(v) for v in value) + "]"
    if isinstance(value, dict):
        if not all(isinstance(k, str) for k in value):
            raise TypeError("canonicalize: keys must be strings")
        keys = sorted(value, key=lambda k: k.encode("utf-16-be", "surrogatepass"))
        return "{" + ",".join(f"{canonicalize(k)}:{canonicalize(value[k])}" for k in keys) + "}"
    raise TypeError(f"canonicalize: unsupported value of type {type(value).__name__}")


def canonical_bytes(value: Any) -> bytes:
    return canonicalize(value).encode("utf-8")


def doc_hash(doc: Any) -> str:
    """Hex SHA-256 of the canonical JSON, ``sig`` included: ``prev``, ``state`` and group hashes."""
    return hashlib.sha256(canonical_bytes(doc)).hexdigest()


_RFC3339 = re.compile(r"([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]{1,9}))?(Z|([+-])([0-9]{2}):([0-9]{2}))")
_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)


def parse_timestamp(text: Any) -> int | None:
    """Strict RFC 3339 with an offset, as epoch milliseconds; None for anything else."""
    if not isinstance(text, str) or len(text) > 40:
        return None
    m = _RFC3339.fullmatch(text)
    if not m:
        return None
    offset = timedelta(0)
    if m[8] != "Z":
        if int(m[10]) > 14 or int(m[11]) > 59:
            return None
        offset = timedelta(hours=int(m[10]), minutes=int(m[11])) * (1 if m[9] == "+" else -1)
    try:
        local = datetime(*(int(m[i]) for i in range(1, 7)), tzinfo=timezone.utc)
    except ValueError:
        return None
    return (local - _EPOCH - offset) // timedelta(milliseconds=1) + int((m[7] or "0").ljust(3, "0")[:3])
