"""Check the private wrapper without putting its bearer token in process arguments."""
import os
import sys

import httpx


def verify(url, models=''):
    token = os.environ.get('VIDEO_PROXY_TOKEN', '')
    if len(token) < 32:
        return False
    try:
        response = httpx.get(
            url.rstrip('/') + '/api/capabilities',
            headers={'Authorization': 'Bearer ' + token},
            timeout=5,
            follow_redirects=False,
        )
        response.raise_for_status()
        value = response.json()
        if not isinstance(value, dict) or value.get('connected') is not True:
            return False
        profiles = value.get('profiles', {})
        return all(any(mode.get('ready') is True for mode in profiles.get(model, {}).values())
                   for model in models.split(',') if model)
    except (httpx.HTTPError, ValueError):
        return False


if __name__ == '__main__':
    sys.exit(0 if verify(sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else '') else 1)
