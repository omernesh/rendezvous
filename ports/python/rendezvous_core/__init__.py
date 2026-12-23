"""Rendezvous core in Python: keys, topics, signed documents, envelopes and file references.

A port of the wire format in ``impl/packages/core/src``. It holds no contacts, consent, ordering or transport.
"""

from .encoding import b32decode, b32encode, b64decode, b64encode, canonical_bytes, canonicalize, doc_hash, parse_timestamp
from .envelope import EnvelopeError, open_envelope, seal_envelope
from .files import open_file, seal_file
from .identity import AgentKey, is_agent_id, nostr_carrier_secret, nostr_p_tag, public_key_from_agent_id
from .sign import sign_doc, verify_doc
from .topics import canon_address, dtopic, idtopic

__all__ = [
    "AgentKey", "EnvelopeError", "b32decode", "b32encode", "b64decode", "b64encode", "canon_address",
    "canonical_bytes", "canonicalize", "doc_hash", "dtopic", "idtopic", "is_agent_id", "nostr_carrier_secret",
    "nostr_p_tag", "open_envelope", "open_file", "parse_timestamp", "public_key_from_agent_id", "seal_envelope",
    "seal_file", "sign_doc", "verify_doc",
]
