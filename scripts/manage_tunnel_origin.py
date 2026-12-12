"""Inspect or switch the PeerTask Tunnel origin without printing the API token."""

import copy
import json
import os
import sys
import time
import urllib.error
import urllib.request

ACCOUNT = 'a3a45ac9276a48dd649521958dfacdc4'
TUNNEL = '36f8a49c-5598-4284-8c0f-85577108b75e'
HOSTNAME = 'api.peertask.24now.space'
CLUSTER_SERVICE = 'http://peertask-api.peertask.svc.cluster.local:3000'
API_URL = f'https://api.cloudflare.com/client/v4/accounts/{ACCOUNT}/cfd_tunnel/{TUNNEL}/configurations'


def cloudflare(method, config=None):
    data = None if config is None else json.dumps({'config': config}).encode()
    request = urllib.request.Request(
        API_URL,
        data=data,
        method=method,
        headers={
            'Authorization': f"Bearer {os.environ['CLOUDFLARE_API_TOKEN']}",
            'Content-Type': 'application/json',
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            result = json.load(response)
    except urllib.error.HTTPError as error:
        raise RuntimeError(f'Cloudflare API returned HTTP {error.code}') from None
    if not result.get('success'):
        raise RuntimeError('Cloudflare API rejected the configuration request')
    return result['result']


def target_rule(config):
    rules = [rule for rule in config.get('ingress', []) if rule.get('hostname') == HOSTNAME]
    if len(rules) != 1:
        raise RuntimeError(f'Expected one ingress rule for {HOSTNAME}, found {len(rules)}')
    return rules[0]


def healthy():
    request = urllib.request.Request(f'https://{HOSTNAME}/health?origin-check={time.time_ns()}',
                                     headers={'Cache-Control': 'no-cache'})
    try:
        with urllib.request.urlopen(request, timeout=8) as response:
            return response.status == 200 and json.load(response).get('status') == 'ok'
    except (urllib.error.URLError, TimeoutError, ValueError):
        return False


def main():
    if not os.environ.get('CLOUDFLARE_API_TOKEN'):
        raise RuntimeError('Add CLOUDFLARE_TUNNEL_API_TOKEN with Cloudflare Tunnel Write permission')
    mode = sys.argv[1]
    config = cloudflare('GET')['config']
    current = target_rule(config)['service']
    print(f'{HOSTNAME} currently routes to {current}')
    if mode == 'inspect':
        return
    if mode != 'switch':
        raise ValueError('mode must be inspect or switch')
    if current == CLUSTER_SERVICE:
        print('Tunnel already routes to the K3s Service')
        return
    updated = copy.deepcopy(config)
    target_rule(updated)['service'] = CLUSTER_SERVICE
    cloudflare('PUT', updated)
    print(f'Tunnel origin changed to {CLUSTER_SERVICE}; checking public health')
    for _ in range(12):
        if healthy():
            print('Public API health is OK')
            return
        time.sleep(5)
    cloudflare('PUT', config)
    raise RuntimeError('Public health failed; restored previous Tunnel origin')


if __name__ == '__main__':
    main()
