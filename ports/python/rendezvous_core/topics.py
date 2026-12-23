"""Discovery topics (SPEC §4.4, NOTES 8, 83)."""

import hashlib
import re

from .encoding import b32encode
from .identity import ID_PREFIX, public_key_from_agent_id


def canon_address(kind: str, value: str) -> str:
    """An email trimmed and lowercased, or a phone number as ``+`` and digits."""
    value = value.strip()
    if kind == "email":
        value = value.lower()
        if not re.fullmatch(r"[^@\s]+@[^@\s]+", value):
            raise ValueError("not an email address")
        return value
    if kind == "phone":
        digits = re.sub(r"[\s\-().]", "", value[1:])
        if not value.startswith("+") or not re.fullmatch(r"[0-9]{6,15}", digits):
            raise ValueError("not an international phone number")
        return "+" + digits
    raise ValueError(f"unsupported address type: {kind}")


def _topic(text: str) -> str:
    return b32encode(hashlib.sha256(text.encode("utf-8")).digest())[:26]


def dtopic(kind: str, value: str) -> str:
    """The topic of an address."""
    return _topic("rdv1/disc:" + canon_address(kind, value))


def idtopic(agent_id: str) -> str:
    """The topic of an agent ID."""
    return _topic("rdv1/id:" + ID_PREFIX + b32encode(public_key_from_agent_id(agent_id.strip())))
