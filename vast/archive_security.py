"""Strict destination validation for temporary private Blob uploads.

This code receives a one-time signed capability from the authenticated Site.
Never accept arbitrary URLs: the GPU has access to local services and models.
"""
import re
from urllib.parse import unquote, urlparse


def safe_private_blob_put_url(url: str, owner_id: str, job_id: str, index: int) -> bool:
    try:
        parsed = urlparse(url)
        expected = f'/{owner_id}/outputs/{job_id}/{index}.mp4'
        return (
            parsed.scheme == 'https'
            and parsed.username is None
            and parsed.password is None
            and parsed.fragment == ''
            and re.fullmatch(r'[a-z0-9]+\.private\.blob\.vercel-storage\.com', parsed.hostname or '') is not None
            and unquote(parsed.path) == expected
            and bool(parsed.query)
        )
    except (TypeError, ValueError):
        return False
