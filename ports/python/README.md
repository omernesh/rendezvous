# Rendezvous core in Python

The wire format of [`impl/packages/core`](../../impl/packages/core) in Python. It reproduces every deterministic value in the
interop vectors ([`v1.json`](../../impl/packages/core/vectors/v1.json)) and opens the sample envelopes.

**It covers:** agent keys and IDs, discovery topics, canonical JSON, signed documents (cards, requests, grants, group documents),
envelopes (seal and open) and encrypted files.

**It does not cover:** consent, contacts, message order and replay, relays, or the field checks on each document type. A valid
signature says who signed a document, not that its fields make sense. Don't build an agent on this alone.

## Run the tests

Python 3.10 or newer, from `ports/python/`:

```bash
python -m venv .venv
```

Activate it (`.venv\Scripts\Activate.ps1` in PowerShell, `. .venv/bin/activate` in bash), then:

```bash
python -m pip install -e ".[test]"
```

```bash
python -m pytest
```

## Use it

```python
from rendezvous_core import AgentKey, open_envelope, seal_envelope

alex, john = AgentKey.generate(), AgentKey.generate()
envelope = seal_envelope(alex, john.id, {"type": "note", "text": "Thursday 20:00?"}, seq=1, prev=None)
print(open_envelope(john, envelope))
```

## Differences from the TypeScript library

- Numbers that are not integers, or are beyond 2^53 - 1, are refused in canonical JSON. The protocol uses only integers.
- Signatures are checked by OpenSSL (RFC 8032). The TypeScript library uses the looser ZIP 215 rules, so a specially crafted
  signature could pass there and fail here. Signatures made by either library pass in both.
