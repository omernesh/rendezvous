"""Signed documents: Ed25519 over ``rdv1/sig:`` and the canonical JSON without ``sig`` (SPEC §4.6, NOTES 2)."""

from typing import Any

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey

from .encoding import b64decode, b64encode, canonical_bytes
from .identity import AgentKey, public_key_from_agent_id


def _signing_bytes(doc: dict[str, Any]) -> bytes:
    return b"rdv1/sig:" + canonical_bytes({k: v for k, v in doc.items() if k != "sig"})


def sign_doc(doc: dict[str, Any], key: AgentKey) -> dict[str, Any]:
    sig = Ed25519PrivateKey.from_private_bytes(key.seed).sign(_signing_bytes(doc))
    return {**doc, "sig": b64encode(sig)}


def verify_doc(doc: Any, signer_id: str) -> bool:
    """Is ``doc`` signed by ``signer_id``? Never raises on bad input."""
    if not isinstance(doc, dict) or not isinstance(doc.get("sig"), str):
        return False
    try:
        public_key = Ed25519PublicKey.from_public_bytes(public_key_from_agent_id(signer_id))
        public_key.verify(b64decode(doc["sig"]), _signing_bytes(doc))
    except (InvalidSignature, ValueError, TypeError, RecursionError):
        return False
    return True
