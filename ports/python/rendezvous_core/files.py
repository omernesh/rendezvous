"""Encrypted files behind a file reference: AES-256-GCM with associated data ``rdv1/blob`` (SPEC §7.7)."""

import hashlib
import os
from typing import Any

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from .encoding import b64decode, b64encode

FILE_AD = b"rdv1/blob"


def seal_file(plain: bytes) -> tuple[bytes, dict[str, Any]]:
    """The ciphertext to upload, and the ``sha256``, ``size`` and ``enc`` of its reference."""
    key, nonce = os.urandom(32), os.urandom(12)
    ciphertext = AESGCM(key).encrypt(nonce, plain, FILE_AD)
    enc = {"alg": "aes256gcm", "key": b64encode(key), "nonce": b64encode(nonce), "plain_sha256": hashlib.sha256(plain).hexdigest()}
    return ciphertext, {"sha256": hashlib.sha256(ciphertext).hexdigest(), "size": len(ciphertext), "enc": enc}


def open_file(ref: dict[str, Any], blob: bytes) -> bytes:
    """Check a fetched blob against its reference and decrypt it. Raises ValueError."""
    if len(blob) != ref["size"] or hashlib.sha256(blob).hexdigest() != ref["sha256"]:
        raise ValueError("the file does not match its reference")
    enc = ref["enc"]
    if enc["alg"] != "aes256gcm":
        raise ValueError("unsupported file encryption")
    try:
        plain = AESGCM(b64decode(enc["key"])).decrypt(b64decode(enc["nonce"]), blob, FILE_AD)
    except InvalidTag as err:
        raise ValueError("file decryption failed") from err
    if hashlib.sha256(plain).hexdigest() != enc["plain_sha256"]:
        raise ValueError("the decrypted file does not match its reference")
    return plain
