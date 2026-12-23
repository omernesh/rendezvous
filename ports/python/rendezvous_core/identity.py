"""Agent keys and agent IDs (SPEC §4.1, §4.2), and the keys derived from them (NOTES 6, 10)."""

import hashlib
from dataclasses import dataclass, field
from typing import Any

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
from cryptography.hazmat.primitives.hashes import SHA256
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from .encoding import b32decode, b32encode

ID_PREFIX = "rdv1:"
_P = 2**255 - 19
_D = -121665 * pow(121666, -1, _P) % _P


@dataclass(frozen=True)
class AgentKey:
    """An agent's 32-byte Ed25519 seed. Its repr leaves the seed out."""

    seed: bytes = field(repr=False)

    def __post_init__(self) -> None:
        if len(self.seed) != 32:
            raise ValueError("agent secret key must be 32 bytes")

    @classmethod
    def generate(cls) -> "AgentKey":
        return cls(Ed25519PrivateKey.generate().private_bytes_raw())

    @property
    def public_key(self) -> bytes:
        return Ed25519PrivateKey.from_private_bytes(self.seed).public_key().public_bytes_raw()

    @property
    def id(self) -> str:
        return ID_PREFIX + b32encode(self.public_key)


def _check_point(public_key: bytes) -> int:
    """The y coordinate of an encoded Ed25519 point; ValueError if it is not on the curve."""
    y = int.from_bytes(public_key, "little")
    sign, y = y >> 255, y & (2**255 - 1)
    if y >= _P:
        raise ValueError("not an Ed25519 point")
    x2 = (y * y - 1) * pow(_D * y * y + 1, -1, _P) % _P
    if (x2 == 0 and sign) or (x2 != 0 and pow(x2, (_P - 1) // 2, _P) != 1):
        raise ValueError("not an Ed25519 point")
    return y


def public_key_from_agent_id(agent_id: Any) -> bytes:
    if not isinstance(agent_id, str) or not agent_id.startswith(ID_PREFIX):
        raise ValueError("not an agent ID")
    public_key = b32decode(agent_id[len(ID_PREFIX):])
    if len(public_key) != 32:
        raise ValueError("malformed agent ID")
    _check_point(public_key)
    return public_key


def is_agent_id(agent_id: Any) -> bool:
    try:
        public_key_from_agent_id(agent_id)
    except ValueError:
        return False
    return True


def x25519_private(key: AgentKey) -> X25519PrivateKey:
    """The X25519 key of an Ed25519 identity: the scalar Ed25519 itself uses (X25519 clamps it)."""
    return X25519PrivateKey.from_private_bytes(hashlib.sha512(key.seed).digest()[:32])


def x25519_public_from_agent_id(agent_id: str) -> X25519PublicKey:
    """The birational map u = (1 + y) / (1 - y)."""
    y = _check_point(public_key_from_agent_id(agent_id))
    if y == 1:
        raise ValueError("agent ID has no X25519 key")
    return X25519PublicKey.from_public_bytes(((1 + y) * pow(1 - y, -1, _P) % _P).to_bytes(32, "little"))


def nostr_carrier_secret(key: AgentKey) -> bytes:
    """The secp256k1 key that signs the agent's Nostr events. It proves nothing about the agent."""
    return HKDF(algorithm=SHA256(), length=32, salt=None, info=b"rdv1/nostr-carrier").derive(key.seed)


def nostr_p_tag(agent_id: str) -> str:
    return public_key_from_agent_id(agent_id).hex()
