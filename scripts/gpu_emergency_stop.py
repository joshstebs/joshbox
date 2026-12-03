"""Stop one identified existing GPU through its provider, without JoshBox or ComfyUI."""
import argparse
import json
import os
import re
import subprocess
import sys
import time
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def gcp_adapter(args):
    if not (re.fullmatch(r'[a-z][a-z0-9-]{4,61}[a-z0-9]', args.project or '')
            and re.fullmatch(r'[a-z]+-[a-z]+[0-9]-[a-z]', args.zone or '')
            and re.fullmatch(r'[a-z][a-z0-9-]{0,62}', args.name or '')):
        raise ValueError('Specify the exact Compute Engine project, zone and instance name.')
    target = [args.name, '--project='+args.project, '--zone='+args.zone, '--quiet']

    def describe():
        record = subprocess.run(['gcloud','compute','instances','describe',*target,'--format=json(id,status)'],
                                capture_output=True, check=True, timeout=20)
        instance = json.loads(record.stdout)
        return str(instance['id']), instance['status']=='TERMINATED'

    def stop():
        subprocess.run(['gcloud','compute','instances','stop',*target,'--async'],
                       capture_output=True, check=True, timeout=20)

    return describe, stop


def vast_adapter(instance_id):
    token = os.environ.get('VAST_API_KEY')
    if not token or not re.fullmatch(r'[1-9][0-9]{0,15}', instance_id):
        raise ValueError('Configure the independent Vast credential and exact numeric instance ID.')
    url = 'https://cloud.vast.ai/api/v0/instances/'+instance_id+'/'
    opener = build_opener(ProxyHandler({}), NoRedirect())

    def request(method):
        body = b'{"state":"stopped"}' if method=='PUT' else None
        req = Request(url, body, {'Authorization':'Bearer '+token, 'Content-Type':'application/json'}, method=method)
        with opener.open(req, timeout=12) as response:
            return json.loads(response.read(65536))

    def describe():
        value = request('GET')
        instance = value.get('instances', value.get('instance', value))
        if isinstance(instance, list):
            (instance,) = instance
        return str(instance['id']), instance.get('actual_status',instance.get('status'))=='stopped'

    def stop():
        if request('PUT').get('success') is False:
            raise RuntimeError('Vast.ai rejected the stop operation.')

    return describe, stop


def stop_and_confirm(instance_id, describe, stop, wait=time.sleep, tries=8):
    observed, stopped = describe()
    if observed != instance_id:
        raise ValueError('Provider instance ID did not match; no stop was sent.')
    if stopped:
        return True
    try:
        stop()
    except (OSError, subprocess.SubprocessError, ValueError, RuntimeError):
        # A lost response can still mean the provider accepted stop. Verify it.
        pass
    for _ in range(tries):
        wait(5)
        try:
            observed, stopped = describe()
        except (OSError, subprocess.SubprocessError, ValueError):
            continue
        if observed != instance_id:
            raise ValueError('Provider instance identity changed while confirming stop.')
        if stopped:
            return True
    return False


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('provider', choices=['gcp','vast'])
    parser.add_argument('--instance-id', required=True)
    parser.add_argument('--confirm', required=True, help='Repeat the exact provider instance ID to request stop')
    parser.add_argument('--project')
    parser.add_argument('--zone')
    parser.add_argument('--name')
    args = parser.parse_args()
    if args.instance_id != args.confirm or not re.fullmatch(r'[1-9][0-9]{0,24}', args.instance_id):
        parser.error('Confirmation must match the numeric instance ID.')
    try:
        describe, stop = gcp_adapter(args) if args.provider=='gcp' else vast_adapter(args.instance_id)
        confirmed = stop_and_confirm(args.instance_id, describe, stop)
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError):
        confirmed = False
    if confirmed:
        print('Provider confirms compute stopped. Persistent resources may still incur charges.')
        return 0
    print('Provider stop is unconfirmed. Check the exact instance in the provider console immediately.',file=sys.stderr)
    return 1


if __name__ == '__main__':
    sys.exit(main())
