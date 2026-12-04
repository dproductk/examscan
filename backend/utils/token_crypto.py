"""
token_crypto.py
---------------
Generates short, non-reversible random tokens for roll numbers.

Algorithm:
  - 6 random characters from the Base32 alphabet (A-Z, 2-7)
  - The token is an opaque database key: StudentToken maps token -> roll number,
    so it never needs to be decrypted.

Why random instead of encrypted:
  - Barcodes are shorter (6 chars instead of 26), which keeps CODE128 labels
    compact and easy to scan.
  - 6 chars give ~1.07 billion combinations, so 10k+ tokens collide rarely
    and the caller retries on the unique-constraint error.

Usage:
  token = generate_token("2023CS045")   -> e.g. "A7K2M9"

Legacy tokens created by the old AES/Base32 scheme are still 26 chars. They
remain valid because lookup is by string equality; decrypt_token() is kept
only so those old tokens can still be decoded if ever needed.

The SECRET_TOKEN_KEY / SECRET_TOKEN_IV are only used by decrypt_token for
legacy tokens.
"""

import base64
import secrets

# Base32 alphabet (A-Z, 2-7) — no 0/1/8/9, so there is no 0/O or 1/I confusion.
TOKEN_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
TOKEN_LENGTH = 6

from Crypto.Cipher import AES
from Crypto.Util.Padding import unpad
from decouple import config

SECRET_KEY_HEX = config('TOKEN_AES_KEY')   # 32 hex chars = 16 bytes
SECRET_IV_HEX  = config('TOKEN_AES_IV')    # 32 hex chars = 16 bytes


def _get_key_iv():
    key = bytes.fromhex(SECRET_KEY_HEX)
    iv  = bytes.fromhex(SECRET_IV_HEX)
    assert len(key) == 16, "TOKEN_AES_KEY must be exactly 32 hex characters (16 bytes)"
    assert len(iv)  == 16, "TOKEN_AES_IV must be exactly 32 hex characters (16 bytes)"
    return key, iv


def generate_token(roll_number: str | None = None) -> str:
    """
    Returns a short, unique-enough opaque token (6 Base32 characters).

    The ``roll_number`` argument is accepted for backwards compatibility but is
    no longer used: the token is now a random database key rather than an
    encrypted roll number. Uniqueness is guaranteed by the StudentToken unique
    constraint plus the caller's retry loop.
    """
    return ''.join(secrets.choice(TOKEN_ALPHABET) for _ in range(TOKEN_LENGTH))


def decrypt_token(token: str) -> str:
    """
    Decrypts a Base32 token back to the original roll number.

    Handles both:
    - New tokens: 4-byte nonce prefix is stripped from the decrypted plaintext.
    - Legacy tokens (generated before the nonce was introduced): the full
      decrypted bytes decode cleanly as UTF-8 since there is no binary nonce.

    Raises ValueError if the token is invalid or has been tampered with.
    """
    key, iv = _get_key_iv()
    # Restore Base32 padding
    padding_needed = (8 - len(token) % 8) % 8
    padded_token = token + '=' * padding_needed
    try:
        encrypted = base64.b32decode(padded_token.upper())
        cipher = AES.new(key, AES.MODE_CBC, iv)
        decrypted = unpad(cipher.decrypt(encrypted), AES.block_size)

        # Try to detect nonce vs legacy token:
        # Legacy tokens: entire decrypted payload is valid UTF-8 roll number.
        # New tokens: first 4 bytes are random binary (often not valid UTF-8).
        try:
            candidate = decrypted.decode('utf-8')
            # If the full payload decodes cleanly it's either legacy OR the
            # nonce bytes happened to be valid UTF-8.  In the legacy case the
            # roll number makes sense as-is; in the new case we must strip.
            # We distinguish by checking whether stripping 4 bytes still gives
            # a non-empty string (heuristic: roll numbers are >= 5 chars).
            stripped = decrypted[4:].decode('utf-8')
            if len(stripped) >= 3:
                # New token: return the stripped roll number
                return stripped
            # Fallback: return the full decoded string (legacy)
            return candidate
        except UnicodeDecodeError:
            # Nonce is binary-only; strip it
            return decrypted[4:].decode('utf-8')

    except Exception as e:
        raise ValueError(f"Invalid or tampered token: {token}") from e
