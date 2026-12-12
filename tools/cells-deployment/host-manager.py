#!/usr/bin/python3 -I
"""Root-side driver for explicitly enrolled Firecracker workloads."""
import concurrent.futures
from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
import tomllib

HELPER = '/usr/local/libexec/nestos-firecracker/cells-manager.py'
UPDATE = '/usr/local/libexec/nestos-firecracker/update-service.py'
FC = '/usr/local/bin/firecracker-server'
SYSTEMCTL = '/usr/bin/systemctl'
BASE = Path('/etc/nestos/firecracker')
STORE = Path('/var/lib/nestos-firecracker/cells-manager')
UNIT = 'nestos-cells-operation-'
KEY = re.compile(r'[a-z0-9][a-z0-9_.-]{0,63}')
UUID = re.compile(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}')
ERROR = re.compile(r'(?:MANAGEMENT_CONNECTION|DIRECTORY|RESOURCE|INVALID_RESOURCE|REMOUNT|SERVICE_UPDATE|SERVICE_PACKAGE|SERVICE_SOURCE)_[A-Z_]+')
HOST = 'firecracker-server'
NETWORK = 'nestos-firecracker-network.service'
ACTIONS = {'start-host', 'enable', 'disable', 'start', 'stop', 'upgrade', 'resources', 'layout', 'directory'}


class Rejected(Exception):
    pass


def require(condition, code):
    if not condition:
        raise Rejected(code)


def command(*args, deadline=8, check=True):
    completed = subprocess.run(args, stdin=subprocess.DEVNULL, capture_output=True, text=True,
                               timeout=deadline, env={'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LANG': 'C.UTF-8'})
    if check and completed.returncode:
        found = ERROR.search(completed.stderr)
        raise Rejected(found[0] if found else 'CELLS_HOST_COMMAND_FAILED')
    return completed.stdout


def trusted(path, file=True):
    path = Path(path)
    require(path.is_absolute() and path.resolve(strict=True) == path, 'CELLS_POLICY_PATH_INVALID')
    for item in (path, *path.parents):
        info = item.stat()
        require(info.st_uid == 0 and not info.st_mode & 0o022, 'CELLS_POLICY_PATH_UNTRUSTED')
    require(path.is_file() if file else path.is_dir(), 'CELLS_POLICY_PATH_INVALID')
    return path


def policy():
    data = tomllib.loads(trusted(BASE/'cells-management.toml').read_text())
    config = tomllib.loads(trusted(BASE/'config.toml').read_text())
    targets = data['cells']
    require(len(targets) <= 32 and all(KEY.fullmatch(vm) for vm in targets), 'CELLS_POLICY_INVALID')
    return targets, config


def status(vm):
    return json.loads(command(FC, 'service', 'status', vm))


def load_managed_bindings(config):
    state_dir = config.get('state_dir')
    if not state_dir:
        return {}
    path = Path(state_dir)/'managed-bindings.json'
    if not path.is_file():
        return {}
    data = json.loads(path.read_text())
    return {key: {'source': value['source'], 'target': value['target'], 'read_only': value.get('readOnly', False),
                  'subdirectories': [{'path': item['path'], 'read_only': item.get('readOnly', False)}
                                     for item in value.get('subdirectories', [])]}
            for key, value in data.items()}


def read_export(binding_id, config, managed=None):
    binding = config.get('bindings', {}).get(binding_id) or (managed or {}).get(binding_id)
    require(binding is not None, 'CELLS_BINDING_NOT_FOUND')
    src, dst = binding['source'], binding['target']
    if binding.get('subdirectories'):
        return [{'hostPath':src+'/'+entry['path'], 'guestPath':dst+'/'+entry['path'],
                 'readOnly':entry.get('read_only', False) or binding.get('read_only', False)}
                for entry in binding['subdirectories']]
    return [{'hostPath':src, 'guestPath':dst, 'readOnly':binding.get('read_only', False)}]


def fingerprint(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def read_cell(vm, machine, rule, config):
    try:
        current = status(vm)
        managed = load_managed_bindings(config)
        profile = config['profiles'][machine['profile']]
        layouts = {layout:read_export(layout, config, managed) for layout in rule.get('layouts', [])
                   if layout in profile.get('bindings', [])}
        directories = current['directories']
        active = current['machine'] or {}
        resources = current.get('resources') or active.get('resources') or {}
        result = {'id':vm, 'service':current['service'], 'state':current['state'], 'supervisor':current['supervisor'],
                  'enabled':current['autostart'], 'mode':current['mode'], 'profile':machine['profile'],
                  'vcpus':resources.get('vcpus'), 'memoryMiB':resources.get('memory_mib'),
                  'maxVcpus':profile.get('max_vcpus', profile['vcpus']),
                  'maxMemoryMiB':profile.get('max_memory_mib', profile['memory_mib']),
                  'directories':directories, 'exports':[row for key in directories for row in read_export(key, config, managed)],
                  'layouts':layouts, 'managedRoots':config.get('managed_roots', []),
                  'upgrades':sorted(rule.get('upgrades', {})),
                  'configurable':current['mode'] == 'resident' and current['rootDisk']['retained']}
        return {**result, 'revision':fingerprint(result)}
    except (Rejected, ValueError, KeyError, subprocess.TimeoutExpired):
        return {'id':vm, 'code':'CELLS_STATUS_UNAVAILABLE'}


def offline_host(rules):
    state = command(SYSTEMCTL, 'show', '--value', '-p', 'ActiveState', HOST+'.service').strip()
    network = command(SYSTEMCTL, 'show', '--value', '-p', 'ActiveState', NETWORK).strip()
    code = 'CELLS_NETWORK_FAILED' if network == 'failed' else 'CELLS_HOST_OFFLINE'
    view = {'id':HOST, 'code':code, 'targets':sorted(rules)}
    if rules and state in ('inactive', 'failed'):
        view['revision'] = fingerprint([view, state, network])
    else:
        view['code'] = 'CELLS_HOST_UNREACHABLE'
    return view


def start_host(request):
    rules, _ = policy()
    require(request['id'] == HOST and rules, 'CELLS_TARGET_NOT_AUTHORIZED')
    view = offline_host(rules)
    require(view.get('revision') == request['revision'], 'CELLS_REVISION_CONFLICT')
    try:
        command(SYSTEMCTL, 'start', HOST+'.service', deadline=120)
    except Rejected:
        raise Rejected(offline_host(rules)['code'])
    for _ in range(20):
        try:
            require(isinstance(json.loads(command(FC, 'list', '--all', '--json'))['vms'], list), 'CELLS_EFFECT_UNCONFIRMED')
            return
        except Rejected as error:
            if str(error) != 'MANAGEMENT_CONNECTION_FAILED':
                raise
            time.sleep(0.5)
    raise Rejected('CELLS_EFFECT_UNCONFIRMED')


def inventory(selected=None):
    rules, config = policy()
    try:
        vmms = json.loads(command(FC, 'list', '--all', '--json'))['vms']
    except Rejected as error:
        if selected or str(error) != 'MANAGEMENT_CONNECTION_FAILED':
            raise
        return [offline_host(rules)]
    positions = {row['id']:row for row in vmms if row.get('service')}
    if selected:
        require(selected in rules and selected in positions, 'CELLS_TARGET_NOT_AUTHORIZED')
        return read_cell(selected, positions[selected], rules[selected], config)
    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
        views = list(pool.map(lambda vm: read_cell(vm, positions[vm], rules[vm], config), sorted(rules.keys() & positions.keys())))
    for view in views:
        latest = STORE/('latest-'+view['id']+'.json')
        if latest.exists():
            view['lastOperation'] = receipt(operation(json.loads(latest.read_text())))
    return views


def plan(request, current):
    action, vm = request['action'], request['id']
    require(current.get('revision') == request['revision'], 'CELLS_REVISION_CONFLICT')
    if action in ('enable', 'disable', 'start'):
        return [FC, 'service', action, vm]
    if action == 'stop':
        unit = 'firecracker-workload@'+vm+'.service'
        keys = ['firecracker-activation@'+vm+'.service', unit] if current['mode'] == 'on-demand' else [unit]
        return [SYSTEMCTL, 'stop', *keys]
    require(current['configurable'], 'CELLS_CHANGE_NOT_SUPPORTED')
    if action == 'layout':
        require(request['layout'] in current['layouts'] and len(current['directories']) == 1, 'CELLS_LAYOUT_NOT_AUTHORIZED')
        return [FC, 'service', 'remount', vm, current['directories'][0], request['layout']]
    if action == 'directory':
        return directory_plan(request, current)
    if action == 'resources':
        validate_resources(request, current)
        return [FC, 'service', 'resize', vm, str(request['vcpus']), str(request['memoryMiB'])]
    return upgrade_plan(request, current)


def directory_plan(request, current):
    vm = request['id']
    require(len(current['directories']) <= 1, 'DIRECTORY_LAYOUT_CONFLICT')
    expected = current['directories'][0] if current['directories'] else '-'
    if request.get('clear'):
        require(expected != '-', 'DIRECTORY_LAYOUT_CONFLICT')
        return [FC, 'service', 'directory', vm, expected, '--clear']
    roots = [Path(root).resolve(strict=True) for root in current.get('managedRoots', [])]
    require(bool(roots), 'DIRECTORY_NOT_AUTHORIZED')
    host_path = Path(request['hostPath'])
    require(host_path.is_absolute() and host_path.is_dir(), 'DIRECTORY_SOURCE_INVALID')
    resolved = host_path.resolve(strict=True)
    require(any(resolved == root or root in resolved.parents for root in roots), 'DIRECTORY_NOT_AUTHORIZED')
    guest_path = request['guestPath']
    require(guest_path.startswith(('/workspace/', '/home/')) and '..' not in Path(guest_path).parts, 'DIRECTORY_TARGET_INVALID')
    mode = 'ro' if request.get('readOnly') else 'rw'
    subs = [f"{item['path']}:{'ro' if item.get('readOnly') else 'rw'}" for item in request.get('subdirectories', [])]
    return [FC, 'service', 'directory', vm, expected, str(resolved), guest_path, mode, *subs]


def expected_exports(request):
    if request.get('clear'):
        return []
    src, dst, ro = str(Path(request['hostPath']).resolve(strict=True)), request['guestPath'], bool(request.get('readOnly'))
    subs = request.get('subdirectories') or []
    if not subs:
        return [{'hostPath': src, 'guestPath': dst, 'readOnly': ro}]
    return sorted([{'hostPath': src + '/' + item['path'], 'guestPath': dst + '/' + item['path'],
                    'readOnly': ro or bool(item.get('readOnly'))} for item in subs], key=lambda x: x['hostPath'])


def upgrade_plan(request, current):
    rules, config = policy()
    vm = request['id']
    require(request['upgrade'] in current['upgrades'], 'CELLS_UPGRADE_NOT_AUTHORIZED')
    approved = rules[vm]['upgrades'][request['upgrade']]
    manifest = trusted(approved['manifest'])
    contents = manifest.read_bytes()
    require(hashlib.sha256(contents).hexdigest() == approved.get('sha256'), 'CELLS_UPGRADE_DIGEST_MISMATCH')
    definition = tomllib.loads(contents.decode())
    profile = config['profiles'][current['profile']]
    resources = definition.get('resources', {})
    effective = resources.get('vcpus',profile['vcpus']), resources.get('memory_mib',profile['memory_mib'])
    require(definition['id'] == current['service'] and definition['profile'] == current['profile']
            and definition.get('directories',[]) == current['directories']
            and effective == (current['vcpus'],current['memoryMiB']), 'CELLS_UPGRADE_CONFIGURATION_CHANGED')
    return ['/usr/bin/python3', '-I', UPDATE, FC, vm, str(manifest), '--identity', str(trusted(approved['identity']))]


def validate_resources(request, current):
    cpu, ram = request['vcpus'], request['memoryMiB']
    require(type(cpu) is int and 1 <= cpu <= current['maxVcpus'] and (cpu == 1 or cpu % 2 == 0),
            'RESOURCE_VCPUS_NOT_AUTHORIZED')
    require(type(ram) is int and 128 <= ram <= current['maxMemoryMiB'], 'RESOURCE_MEMORY_NOT_AUTHORIZED')


def verify(request, before, new):
    action = request['action']
    running = lambda view: view['supervisor'] == 'active' or view['state'] == 'ready'
    if action in ('enable','disable'):
        return new['enabled'] == (action == 'enable')
    if action == 'start':
        return new['state'] == 'ready' or new['mode'] == 'on-demand' and status(new['id'])['activation'] == 'active'
    if action == 'stop':
        return new['state'] == 'stopped' and new['enabled'] == before['enabled']
    if action == 'layout':
        return new['directories'] == [request['layout']] and running(new) == running(before)
    if action == 'directory':
        actual = sorted(new['exports'], key=lambda x: x['hostPath'])
        return actual == expected_exports(request) and running(new) == running(before)
    if action == 'resources':
        return (new['vcpus'],new['memoryMiB']) == (request['vcpus'],request['memoryMiB']) and running(new) == running(before)
    return running(new) == running(before) and new['enabled'] == before['enabled']


def operation(identifier):
    require(isinstance(identifier, str) and UUID.fullmatch(identifier), 'CELLS_OPERATION_ID_INVALID')
    STORE.mkdir(mode=0o700, exist_ok=True)
    return STORE/(identifier+'.json')


@contextmanager
def lock(name):
    with open(STORE/(name+'.lock'), 'a') as file:
        fcntl.flock(file.fileno(), fcntl.LOCK_EX)
        yield


def save(path, data):
    with tempfile.NamedTemporaryFile(mode='w', dir=STORE, delete=False) as file:
        json.dump(data, file)
        file.flush()
        os.fsync(file.fileno())
    os.replace(file.name, path)
    target = os.open(STORE, os.O_DIRECTORY)
    try:
        os.fsync(target)
    finally:
        os.close(target)


def receipt(path):
    require(path.is_file(), 'CELLS_OPERATION_NOT_FOUND')
    result = json.loads(path.read_text())
    if result['state'] in ('queued','running') and time.time() - result['updatedAt'] > 15:
        if command(SYSTEMCTL,'is-active',UNIT+path.stem+'.service',check=False).strip() not in ('active','activating'):
            result.update(state='unknown',code='CELLS_OPERATION_UNCONFIRMED')
    return {key: value for key, value in result.items() if key not in ('input', 'updatedAt')}


def submit(request):
    path = operation(request['operationId'])
    vm, action = request['id'], request['action']
    require(KEY.fullmatch(vm) and action in ACTIONS, 'CELLS_COMMAND_INVALID')
    rules, _ = policy()
    require((vm == HOST and rules) if action == 'start-host' else vm in rules, 'CELLS_TARGET_NOT_AUTHORIZED')
    with lock('submit-'+vm), lock('operation-'+path.stem):
        if path.exists():
            require(json.loads(path.read_text())['input'] == request, 'CELLS_OPERATION_ID_CONFLICT')
            return receipt(path)
        latest = STORE/('latest-'+vm+'.json')
        if latest.exists():
            require(receipt(operation(json.loads(latest.read_text())))['state'] not in ('queued','running'), 'CELLS_OPERATION_BUSY')
        save(path, {'input':request, 'id':vm, 'action':action, 'operationId':path.stem,
                    'state':'queued','code':'CELLS_OPERATION_QUEUED','updatedAt':time.time()})
        save(latest, path.stem)
        command('/usr/bin/systemd-run','--collect','--quiet','--unit='+UNIT+path.stem,
                '--property=RuntimeMaxSec=760','--property=Type=exec',HELPER,'worker',path.stem)
        return receipt(path)


def worker(identifier):
    path = operation(identifier)
    with lock('operation-'+identifier):
        record = json.loads(path.read_text())
        if record['state'] != 'queued':
            return
        started = time.monotonic()
        record.update(state='running',code='CELLS_OPERATION_RUNNING',updatedAt=time.time())
        save(path, record)
        execute(record)
        record.update(durationMs=round((time.monotonic()-started)*1000),updatedAt=time.time())
        save(path, record)
        print(json.dumps(receipt(path)), flush=True)


def execute(record):
    request = record['input']
    try:
        if request['action'] == 'start-host':
            start_host(request)
            record.update(state='succeeded',code='OK')
            return
        before = inventory(record['id'])
        command(*plan(request, before), deadline=620)
        if request['action'] == 'upgrade' and before['state'] == 'stopped':
            command(SYSTEMCTL, 'stop', 'firecracker-workload@'+record['id']+'.service', deadline=100)
        require(verify(request, before, inventory(record['id'])), 'CELLS_EFFECT_UNCONFIRMED')
        record.update(state='succeeded',code='OK')
    except subprocess.TimeoutExpired:
        record.update(state='unknown',code='CELLS_OPERATION_TIMEOUT')
    except Rejected as error:
        code = str(error)
        state = 'unknown' if code in ('CELLS_HOST_COMMAND_FAILED','CELLS_EFFECT_UNCONFIRMED','REMOUNT_RECOVERY_UNCONFIRMED') else 'failed'
        record.update(state=state,code=code)
    except (ValueError, KeyError, TypeError, OSError):
        record.update(state='unknown',code='CELLS_OPERATION_UNCONFIRMED')


def dispatch():
    request = json.loads(sys.stdin.read(8193))
    mode = request['mode']
    if mode == 'list':
        return inventory()
    if mode == 'receipt':
        return receipt(operation(request['operationId']))
    if mode == 'submit':
        return submit(request['command'])
    raise Rejected('CELLS_COMMAND_INVALID')


if __name__ == '__main__':
    try:
        if len(sys.argv) == 3 and sys.argv[1] == 'worker':
            worker(sys.argv[2])
        elif len(sys.argv) == 1:
            print(json.dumps(dispatch(), ensure_ascii=False))
        else:
            raise Rejected('CELLS_COMMAND_INVALID')
    except (Rejected, OSError, ValueError, TypeError, KeyError, subprocess.TimeoutExpired) as error:
        print(json.dumps({'code':str(error) if isinstance(error,Rejected) else 'CELLS_HOST_UNAVAILABLE'}))
        sys.exit(1)
