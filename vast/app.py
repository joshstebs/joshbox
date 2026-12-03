"""Authenticated, single-owner-per-request ComfyUI proxy with durable job receipts.

No GPU provisioning, downloads, workflow installation, or automatic resubmission.
Run exactly one Uvicorn worker. The private Site supplies owner_id server-side.
"""
import asyncio
import copy
import hashlib
import json
import os
import re
import secrets
import sqlite3
import time
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import urlencode, urlparse
from uuid import UUID

import httpx
import websockets
from fastapi import FastAPI, HTTPException, Request, Depends
from fastapi.responses import FileResponse, StreamingResponse
from pydantic import BaseModel, Field, field_validator, model_validator
from workflow_readiness import missing_requirements, fixed_controls
from workflow_preflight import preflight_errors
from creative_catalog import read_catalog, resolve_workflow, resolve_lora, usable_loras, lora_slots, lora_choices, assert_workflow_mode

DATA = Path(os.environ.get('JOSHBOX_DATA_DIR', '/workspace/joshbox-data'))
DATA.mkdir(mode=0o700, parents=True, exist_ok=True)
DB = sqlite3.connect(DATA / 'jobs.sqlite3', check_same_thread=False, timeout=30)
DB.row_factory = sqlite3.Row
DB.execute('PRAGMA journal_mode=WAL')
DB.execute('CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, owner TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL)')
DB.execute("""CREATE TABLE IF NOT EXISTS job_inputs (
    job_id TEXT PRIMARY KEY, image_name TEXT NOT NULL, image_bytes BLOB NOT NULL,
    image_type TEXT NOT NULL, end_name TEXT, end_bytes BLOB, end_type TEXT
)""")
DB.execute('DROP INDEX IF EXISTS active_owner')
DB.commit()
QUEUE_LIMIT = 3  # ComfyUI executes these FIFO, with one GPU render at a time.
COMFY = os.environ.get('COMFY_URL', 'http://127.0.0.1:8188').rstrip('/')
if urlparse(COMFY).hostname not in ('127.0.0.1', 'localhost', '::1'):
    raise RuntimeError('The wrapper must connect to local ComfyUI.')
TOKEN = os.environ.get('VIDEO_PROXY_TOKEN', '')
tasks: dict[str, asyncio.Task] = {}
# ltx23 is intentionally absent: there is no shipped workflow or model pack for
# it, so accepting it produced a guaranteed 503 after validation.
VIDEO_PROFILES = {p['model']: p for p in json.loads(
    (Path(__file__).resolve().parent.parent / 'public' / 'video-profiles.json').read_text(encoding='utf-8')
)}
MODELS = {model: preset['env'] for model, preset in VIDEO_PROFILES.items()}

class Settings(BaseModel):
    request_id: UUID
    owner_id: str = Field(min_length=1, max_length=100)
    prompt: str = Field(min_length=8, max_length=3000)
    negative: str = Field(default='', max_length=1500)
    mode: str = 'quality'
    model: str = 'minimax_h3'
    workflow_id: str = 'default'
    lora_id: str = ''
    lora_strength: float = Field(default=1.0, ge=0, le=2)
    width: int = Field(default=1024, ge=256, le=2048)
    height: int = Field(default=576, ge=256, le=2048)
    frames: int = Field(default=124, ge=5, le=362)
    fps: int = Field(default=24, ge=1, le=60)
    steps: int = Field(default=20, ge=1, le=100)
    motion_bucket: int = Field(default=127, ge=0, le=255)
    motion_scale: float = Field(default=1, ge=0, le=10)
    seed: int = Field(ge=0, le=2147483647)

    @model_validator(mode='after')
    def native_defaults(self):
        # Only omitted values are filled from the shared V3 preset registry.
        profile = VIDEO_PROFILES.get(self.model)
        if profile is None:
            return self
        mode = profile['profiles'].get(self.mode)
        if mode is None:
            return self
        canvas = mode['canvas']
        defaults = {'width': canvas[0], 'height': canvas[1],
                    'frames': profile['frames'], 'fps': profile['fps'],
                    'steps': mode['steps']}
        for key, value in defaults.items():
            if key not in self.model_fields_set:
                setattr(self, key, value)
        return self

    @field_validator('mode')
    @classmethod
    def valid_mode(cls, value):
        if value not in ('fast', 'quality'): raise ValueError('Unknown mode')
        return value

    @field_validator('model')
    @classmethod
    def valid_model(cls, value):
        if value not in MODELS: raise ValueError('Unknown model profile')
        return value

async def auth(request: Request):
    if len(TOKEN) < 32: raise HTTPException(503, 'Proxy authentication is not configured.')
    supplied = request.headers.get('authorization', '')
    if not secrets.compare_digest(supplied.encode(), ('Bearer ' + TOKEN).encode()): raise HTTPException(401, 'Unauthorized')

def get_job(job_id: str, owner: str | None = None):
    try: UUID(job_id)
    except ValueError: raise HTTPException(404, 'Job not found')
    row = DB.execute('SELECT * FROM jobs WHERE id=?', (job_id,)).fetchone()
    if not row or (owner is not None and row['owner'] != owner): raise HTTPException(404, 'Job not found')
    return json.loads(row['data'])

def update(job, event, **fields):
    saved = {**job, **fields, 'event': event, 'revision': job.get('revision', 0) + 1}
    if fields.get('message'):
        saved['logs'] = (job.get('logs', []) + [{'time': time.time(), 'message': fields['message']}])[-100:]
    with DB:
        DB.execute('UPDATE jobs SET status=?,data=? WHERE id=?', (saved['status'], json.dumps(saved), job['id']))
        if saved.get('submission_started') or saved['status'] in ('failed', 'complete'):
            DB.execute('DELETE FROM job_inputs WHERE job_id=?', (job['id'],))
    job.update(saved)

def pending_input(job_id):
    row = DB.execute('SELECT * FROM job_inputs WHERE job_id=?', (job_id,)).fetchone()
    if row is None:
        return None, None
    image = (row['image_name'], row['image_bytes'], row['image_type'])
    ending = (row['end_name'], row['end_bytes'], row['end_type']) if row['end_name'] else None
    return image, ending

def template_for(mode, model='minimax_h3', workflow_id='default'):
    name = 'WORKFLOW_' + MODELS[model] + '_' + mode.upper() + '_PATH'
    default_path = os.environ.get(name, '') or (os.environ.get('WORKFLOW_' + mode.upper() + '_PATH', '') if model=='minimax_h3' else '')
    filename = resolve_workflow(read_catalog(), model, mode, workflow_id, default_path)
    if not filename or not Path(filename).is_file(): raise HTTPException(503, f'The {mode} workflow has not been configured.')
    try: graph = json.loads(Path(filename).read_text())
    except (ValueError, OSError): raise HTTPException(503, 'Workflow file could not be read.')
    if not isinstance(graph, dict) or not 1 <= len(graph) <= 180: raise HTTPException(503, 'Use an API-format workflow export.')
    for node in graph.values():
        if not isinstance(node, dict) or not isinstance(node.get('inputs'), dict) or not isinstance(node.get('class_type'), str): raise HTTPException(503, 'Use API-format workflow JSON, not a node-editor export.')
        if re.search(r'api|openai|replicate|falai|runway|kling|luma|gemini|anthropic|minimax(?!h3)', node['class_type'], re.I): raise HTTPException(503, 'Only trusted local GPU workflows are supported.')
    text = json.dumps(graph)
    if model == 'wan22_5b' and '"$image"' not in text:
        raise HTTPException(503, 'The Wan 5B export has no starting-image connection. Install a verified image-connected API export before image-to-video generation.')
    if '"$prompt"' not in text or '"$image"' not in text: raise HTTPException(503, 'Map the workflow prompt and starting image inputs first.')
    return graph

async def installed_nodes(client):
    try:
        response = await client.get(COMFY + '/object_info')
        response.raise_for_status()
        return response.json()
    except (httpx.HTTPError, ValueError):
        raise HTTPException(503, 'Could not verify installed nodes and weights with ComfyUI.')


def supports_end_frame(object_info):
    schema = object_info.get('MiniMaxH3ImageToVideo', {}).get('input', {}) if isinstance(object_info, dict) else {}
    return any('last_frame' in schema.get(group, {}) for group in ('required', 'optional'))


def graph_capability(graph, catalog, model, mode, object_info):
    assert_workflow_mode(catalog, graph, model, mode)
    missing = missing_requirements(graph, object_info)
    invalid = preflight_errors(graph, model, mode)
    loras = usable_loras(catalog, model, mode, graph, object_info)
    requires_lora = lora_slots(graph)
    if requires_lora and not loras:
        missing.append('No compatible installed LoRA for this loader.')
    text = json.dumps(graph)
    keys = ('width','height','frames','fps','steps','seed','negative','motion_bucket','motion_scale')
    profile = VIDEO_PROFILES[model]['profiles'].get(mode, {})
    return {
        'ready': not missing and not invalid, 'missing': missing, 'invalid': invalid, 'fixed': fixed_controls(graph),
        'controls': [key for key in keys if json.dumps('$' + key) in text],
        'h3': any(n['class_type'] == 'MiniMaxH3ImageToVideo' for n in graph.values()),
        'requiresLora': requires_lora, 'loras': loras,
        'stepRange': profile.get('stepRange') if json.dumps('$half_steps') in text else None,
        'endFrame': json.dumps('$end_image') in text and supports_end_frame(object_info),
    }


async def workflow(settings, image, end_image=None):
    graph = template_for(settings.mode, settings.model, settings.workflow_id)
    end_nodes = {key for key, node in graph.items()
                 if node['class_type'] == 'LoadImage' and node['inputs'].get('image') == '$end_image'}
    if end_image and not end_nodes:
        raise HTTPException(422, 'The selected workflow does not support an ending frame.')
    if not end_image and end_nodes:
        graph = copy.deepcopy(graph)
        for key in end_nodes:
            del graph[key]
        for node in graph.values():
            last = node['inputs'].get('last_frame')
            if isinstance(last, list) and len(last) == 2 and last[0] in end_nodes:
                del node['inputs']['last_frame']
    catalog = read_catalog()
    # A Fast-only LoRA (M3_V1/turbo family) must never be served by Quality,
    # including when the operator baked it into the graph instead of a slot.
    assert_workflow_mode(catalog, graph, settings.model, settings.mode)
    async with httpx.AsyncClient(timeout=8, trust_env=False) as client:
        object_info = await installed_nodes(client)
    if end_image and not supports_end_frame(object_info):
        raise HTTPException(422, 'The installed ComfyUI H3 node lacks an ending-frame input.')
    lora_values = resolve_lora(catalog, settings.model, settings.mode, graph, settings.lora_id, settings.lora_strength, lora_choices(object_info))
    invalid = preflight_errors(graph, settings.model, settings.mode, settings, lora_values)
    if invalid:
        raise HTTPException(422, ' '.join(invalid))
    for key, value in fixed_controls(graph).items():
        if getattr(settings, key) != value:
            raise HTTPException(422, f'This workflow fixes {key} at {value}.')
    h3 = any(n['class_type'] == 'MiniMaxH3ImageToVideo' for n in graph.values())
    if h3 and settings.fps != VIDEO_PROFILES['minimax_h3']['fps']:
        raise HTTPException(422, 'Native MiniMax H3 requires 24 FPS.')
    preset = VIDEO_PROFILES[settings.model]
    grid = preset['pixelGrid']
    if settings.width % grid or settings.height % grid:
        raise HTTPException(422, f'Dimensions must be multiples of {grid}.')
    if (settings.frames - preset['frameBase']) % preset['frameStep']:
        raise HTTPException(422, f"Use a frame count on the {preset['frameStep']}k+{preset['frameBase']} grid for this model.")
    if '"$half_steps"' in json.dumps(graph):
        spec = preset['profiles'].get(settings.mode, {}).get('stepRange')
        if not spec or not spec[0] <= settings.steps <= spec[1] or (settings.steps - spec[0]) % spec[2]:
            raise HTTPException(422, 'Wan 14B Quality uses an even step count from 20 to 30, split evenly between both experts.')
    values = {'$prompt': settings.prompt, '$negative': settings.negative, '$image': image, '$end_image': end_image, '$width': settings.width, '$height': settings.height, '$frames': settings.frames, '$fps': settings.fps, '$steps': settings.steps, '$half_steps': settings.steps // 2, '$seed': settings.seed, '$motion_bucket': settings.motion_bucket, '$motion_scale': settings.motion_scale, **lora_values}
    def replace(value):
        if isinstance(value, str) and value.startswith('$'):
            if value not in values: raise HTTPException(503, 'Unknown workflow input placeholder.')
            return values[value]
        if isinstance(value, list): return [replace(x) for x in value]
        if isinstance(value, dict): return {k: replace(v) for k, v in value.items()}
        return value
    mapped = replace(copy.deepcopy(graph))
    missing = missing_requirements(mapped, object_info)
    if missing:
        raise HTTPException(422, ('Workflow requirements are missing: ' + ', '.join(missing))[:270])
    return mapped

async def archive(client, job, entry):
    if entry.get('status', {}).get('status_str') == 'error':
        update(job, 'error', status='failed', message='ComfyUI reported an execution error. Check its private log.'); return
    files = []
    for node in entry.get('outputs', {}).values():
        for key in ('images', 'gifs', 'videos'):
            for file in node.get(key, []) if isinstance(node.get(key), list) else []:
                name, folder = file.get('filename', ''), file.get('subfolder', '')
                if file.get('type', 'output') != 'output' or not name.lower().endswith('.mp4') or '/' in name or '\\' in name or '..' in name or '..' in re.split(r'[/\\]', folder): continue
                if (name, folder) not in [(x['filename'], x['subfolder']) for x in files]: files.append({'filename': name, 'subfolder': folder, 'type': 'output'})
    if not files: update(job, 'error', status='failed', message='The workflow finished without a saved MP4. Configure SaveVideo for MP4.'); return
    update(job, 'status', status='saving', message='Saving the finished MP4.')
    directory = DATA / job['id']; directory.mkdir(exist_ok=True)
    saved = []
    for index, file in enumerate(files[:8]):
        path = directory / f'{index}.mp4'; partial = path.with_suffix('.part')
        try:
            async with client.stream('GET', COMFY + '/view', params=file, timeout=120) as response:
                response.raise_for_status(); size = 0
                digest = hashlib.sha256()
                with partial.open('wb') as output:
                    async for chunk in response.aiter_bytes():
                        size += len(chunk)
                        if size > 512 * 1024 ** 2: raise RuntimeError('Output exceeds the 512 MB limit.')
                        digest.update(chunk)
                        output.write(chunk)
            if size < 12: raise RuntimeError('Empty video output.')
            partial.replace(path)
            saved.append({'filename': file['filename'], 'index': index, 'kind': 'video',
                          'bytes': size, 'sha256': digest.hexdigest()})
        finally:
            if partial.exists(): partial.unlink()
    update(job, 'completed', status='complete', media=saved, message='Video saved. Ready to download.')

async def locate_receipt(client, job):
    response = await client.get(COMFY + '/queue')
    response.raise_for_status()
    queue = response.json()
    for row in queue.get('queue_running', []) + queue.get('queue_pending', []):
        if len(row) > 3 and isinstance(row[3], dict) and row[3].get('client_id') == job['id']: return row[1]
    response = await client.get(COMFY + '/history', params={'max_items': 100})
    response.raise_for_status()
    history = response.json()
    for pid, entry in history.items():
        prompt = entry.get('prompt', [])
        if len(prompt) > 3 and isinstance(prompt[3], dict) and prompt[3].get('client_id') == job['id']: return pid
    return None

async def run_job(job):
    submitted = job.get('submission_started', False)
    graph = None
    try:
        upload, ending = pending_input(job['id'])
        submitted = submitted or not upload
        async with httpx.AsyncClient(timeout=20, trust_env=False) as client:
            # Connect before submitting so the first progress event is not lost.
            ws_url = COMFY.replace('http://', 'ws://').replace('https://', 'wss://') + '/ws?' + urlencode({'clientId': job['id']})
            try: ws = await websockets.connect(ws_url, open_timeout=10, max_size=2*1024**2)
            except Exception: ws = None  # History polling still confirms completion.
            reconnect_at = time.monotonic() + 5
            try:
                if not submitted:
                    response = await client.post(COMFY + '/upload/image', files={'image': upload}, data={'overwrite': 'false'}); response.raise_for_status(); info = response.json()
                    image = (info.get('subfolder', '') + '/' + info['name']).lstrip('/')
                    end_image = None
                    if ending:
                        response = await client.post(COMFY + '/upload/image', files={'image': ending}, data={'overwrite': 'false'})
                        response.raise_for_status()
                        info = response.json()
                        end_image = (info.get('subfolder', '') + '/' + info['name']).lstrip('/')
                    graph = await workflow(Settings(**job['settings']), image, end_image)
                    # Once this boundary is persisted, recover only through
                    # the queue/history even when the prompt response is lost.
                    update(job, 'status', submission_started=True, message='Sending the workflow to ComfyUI.')
                    submitted = True
                    response = await client.post(COMFY + '/prompt', json={'prompt': graph, 'client_id': job['id']})
                    if response.status_code in (400, 401, 403, 404, 422): update(job, 'error', status='failed', message='ComfyUI rejected the workflow. Verify its installed models and inputs.'); return
                    response.raise_for_status(); pid = response.json().get('prompt_id')
                    if not pid: raise RuntimeError('Missing receipt')
                    update(job, 'status', status='queued', prompt_id=pid, message='Accepted by ComfyUI.')
                if not job.get('prompt_id'):
                    pid = await locate_receipt(client, job)
                    if not pid: update(job, 'error', status='uncertain', message='Submission is unconfirmed. Check the GPU queue before retrying.'); return
                    update(job, 'status', status='queued', prompt_id=pid, message='Recovered the existing GPU job.')
                deadline = time.monotonic() + 6*3600
                misses = 0
                while time.monotonic() < deadline:
                    if ws is None and time.monotonic() >= reconnect_at:
                        try:
                            ws = await websockets.connect(ws_url, open_timeout=2, max_size=2*1024**2)
                        except (OSError, TimeoutError, websockets.exceptions.WebSocketException):
                            reconnect_at = time.monotonic() + 5
                    if ws:
                        try:
                            raw = await asyncio.wait_for(ws.recv(), 2)
                            if isinstance(raw, str):
                                message = json.loads(raw); data = message.get('data', {}); event = message.get('type')
                                if data.get('prompt_id') == job['prompt_id'] or (data.get('prompt_id') is None and job['status']=='running'):
                                    if event == 'executing' and data.get('node'):
                                        node_id = str(data['node']); name = graph.get(node_id, {}).get('_meta', {}).get('title', graph.get(node_id, {}).get('class_type', 'ComfyUI node')) if graph else 'ComfyUI node ' + node_id
                                        update(job, 'progress', status='running', node=name, step=0, total=0, message='Running: ' + name)
                                    elif event == 'progress': update(job, 'progress', status='running', step=data.get('value', 0), total=data.get('max', 0))
                        except asyncio.TimeoutError: pass
                        except (OSError, ValueError, websockets.exceptions.WebSocketException):
                            await ws.close()
                            ws = None
                            reconnect_at = time.monotonic() + 5
                    else: await asyncio.sleep(2)
                    try:
                        response = await client.get(COMFY + '/history/' + job['prompt_id']); response.raise_for_status(); entry = response.json().get(job['prompt_id'])
                        misses = 0
                    except (httpx.HTTPError, ValueError, OSError):
                        # One ComfyUI blip must not end a long render. Only
                        # consecutive failures give up, and they back off.
                        misses += 1
                        if misses >= 15: raise
                        await asyncio.sleep(min(10, 2 * misses)); continue
                    if entry and (entry.get('status', {}).get('completed') or entry.get('status', {}).get('status_str') == 'error'):
                        await archive(client, job, entry); return
                update(job, 'error', status='uncertain', message='The monitor timed out. The GPU job may still be running; do not resubmit.')
            finally:
                if ws: await ws.close()
    except HTTPException as failure:
        if not submitted and failure.status_code in (400, 401, 403, 404, 422):
            update(job, 'error', status='failed', message='The workflow no longer passes validation. No render was submitted.')
        else:
            update(job, 'error', status='uncertain' if submitted else 'submitting',
                   message='GPU communication was interrupted. JoshBox will check the existing job again.')
    except Exception:
        update(job, 'error', status='uncertain' if submitted else 'submitting',
               message='GPU communication or saving was interrupted. JoshBox will check the existing job again.')
    finally: tasks.pop(job['id'], None)

def start_task(job):
    if job['id'] not in tasks: tasks[job['id']] = asyncio.create_task(run_job(job))

@asynccontextmanager
async def lifespan(_app):
    for row in DB.execute("SELECT data FROM jobs WHERE status NOT IN ('complete','failed')").fetchall(): start_task(json.loads(row['data']))
    yield
    for task in list(tasks.values()): task.cancel()
    await asyncio.gather(*list(tasks.values()), return_exceptions=True)

app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None)

@app.get('/healthz')
async def healthz():
    # Non-secret deployment identity. A readiness check can compare the local
    # and public answers to prove the public hostname reaches THIS wrapper
    # instead of another tunnel's backend (for example the Vast one).
    return {'service': 'JoshBox', 'running': True, 'deployment': os.environ.get('JOSHBOX_DEPLOYMENT_ID', '').strip()[:64]}

@app.get('/api/capabilities', dependencies=[Depends(auth)])
async def capabilities():
    async with httpx.AsyncClient(timeout=5, trust_env=False) as client:
        try:
            response = await client.get(COMFY + '/system_stats')
            response.raise_for_status()
            devices = response.json().get('devices', [])
        except Exception: raise HTTPException(503, 'ComfyUI is not responding.')
        object_info = await installed_nodes(client)
    catalog = read_catalog()
    profiles = {}
    workflow_options = []
    for model in MODELS:
        modes = {}
        for mode in ('quality', 'fast'):
            try:
                graph = template_for(mode, model)
                capability = graph_capability(graph, catalog, model, mode, object_info)
                modes[mode] = capability
                workflow_options.append({'id':'default','model':model,'mode':mode,'name':'Default '+mode.title(),**capability})
            except HTTPException as exc:
                modes[mode] = {'ready': False, 'controls': [], 'missing': [str(exc.detail)]}
        profiles[model] = modes
    for entry in catalog['workflows']:
        try:
            graph=template_for(entry['mode'],entry['model'],entry['id'])
            capability = graph_capability(graph, catalog, entry['model'], entry['mode'], object_info)
            workflow_options.append({'id':entry['id'],'name':entry['name'],'model':entry['model'],'mode':entry['mode'],**capability})
        except HTTPException as exc:
            workflow_options.append({'id':entry['id'],'name':entry['name'],'model':entry['model'],'mode':entry['mode'],'ready':False,'missing':[str(exc.detail)],'loras':[]})
    gpu_memory = [device.get('vram_total') for device in devices if isinstance(device, dict) and device.get('type') in ('cuda', 'xpu')]
    single_gpu = gpu_memory[0] if len(gpu_memory)==1 else None
    vram = single_gpu / 1024**3 if type(single_gpu) is int and single_gpu > 0 else None
    return {'connected': True, 'queueCancellation': True, 'deployment': os.environ.get('JOSHBOX_DEPLOYMENT_ID', '').strip()[:64], 'profiles': profiles, 'workflows':workflow_options,
            'vramGiB': vram, 'modes': profiles['minimax_h3']}

async def image_upload(form, field, name, limit):
    image = form.get(field)
    if not image or not hasattr(image, 'read'):
        raise HTTPException(422, 'Select a valid ' + ('ending' if field == 'end_image' else 'starting') + ' image.')
    content = await image.read(limit+1)
    if len(content) > limit:
        raise HTTPException(413, 'Starting and ending images must total 4 MB or less.')
    ext = 'png' if content.startswith(b'\x89PNG\r\n\x1a\n') else 'jpg' if content.startswith(b'\xff\xd8\xff') else 'webp' if content[:4]==b'RIFF' and content[8:12]==b'WEBP' else None
    if not ext:
        raise HTTPException(422, 'Use PNG, JPG, or WebP.')
    return name+'.'+ext, content, ('image/jpeg' if ext=='jpg' else 'image/'+ext)


@app.post('/api/generate', dependencies=[Depends(auth)])
async def generate(request: Request):
    if int(request.headers.get('content-length', '0')) > 4_400_000: raise HTTPException(413, 'Image exceeds the 4 MB upload limit.')
    form = await request.form()
    try:
        try: settings = Settings.model_validate_json(str(form['settings']))
        except Exception: raise HTTPException(422, 'Check the generation settings.')
        job_id = str(settings.request_id)
        existing = DB.execute('SELECT owner,data FROM jobs WHERE id=?', (job_id,)).fetchone()
        if existing:
            if existing['owner'] != settings.owner_id: raise HTTPException(404, 'Job not found')
            job = json.loads(existing['data'])
            if job['status'] not in ('complete','failed'): start_task(job)
        else:
            upload = await image_upload(form, 'image', job_id, 4_000_000)
            ending = await image_upload(form, 'end_image', job_id+'-end', 4_000_000-len(upload[1])) if 'end_image' in form else None
            await workflow(settings, 'pending.png', 'pending-end.png' if ending else None)
            job = {'id': job_id, 'status': 'submitting', 'settings': settings.model_dump(mode='json'), 'revision': 0, 'event': 'status', 'step': 0, 'total': 0, 'node': '', 'media': [], 'logs': []}
            try:
                with DB:
                    inserted = DB.execute(
                        "INSERT INTO jobs SELECT ?,?,?,? WHERE "
                        "(SELECT COUNT(*) FROM jobs WHERE status IN ('submitting','queued','running','saving','uncertain')) < ?",
                        (job_id, settings.owner_id, 'submitting', json.dumps(job), QUEUE_LIMIT),
                    )
                    if inserted.rowcount == 1:
                        DB.execute('INSERT INTO job_inputs VALUES (?,?,?,?,?,?,?)',
                                   (job_id, *upload, *(ending or (None, None, None))))
                    elif DB.execute('SELECT 1 FROM jobs WHERE id=?', (job_id,)).fetchone():
                        job = get_job(job_id, settings.owner_id)
                    else:
                        raise HTTPException(409, 'The GPU queue is full (three unfinished generations). Wait for a result.')
            except sqlite3.IntegrityError:
                job = get_job(job_id, settings.owner_id)
            if job['status'] not in ('complete','failed'):
                start_task(job)
        async def events():
            revision = -1
            while True:
                current = get_job(job_id, settings.owner_id)
                if current['revision'] != revision:
                    revision = current['revision']; public = {k:v for k,v in current.items() if k not in ('settings', 'submission_started')}
                    yield 'event: '+current['event']+'\ndata: '+json.dumps(public)+'\n\n'
                if current['status'] in ('complete','failed','uncertain'): break
                yield ': heartbeat\n\n'; await asyncio.sleep(1)
        return StreamingResponse(events(), media_type='text/event-stream', headers={'Cache-Control':'no-cache','X-Accel-Buffering':'no'})

    finally:
        await form.close()

@app.get('/api/jobs/{job_id}', dependencies=[Depends(auth)])
async def job_status(job_id: str, owner_id: str, observe: bool = False):
    job = get_job(job_id, owner_id)
    if observe:
        return {key: job.get(key) for key in ('status', 'step', 'total')}
    if job['status'] not in ('complete','failed'): start_task(job)
    return {k:v for k,v in job.items() if k not in ('settings', 'submission_started')}

@app.post('/api/jobs/{job_id}/cancel', dependencies=[Depends(auth)])
async def cancel_queued_job(job_id: str, owner_id: str):
    job = get_job(job_id, owner_id)
    if job.get('cancelled'):
        return {'cancelled': True}
    prompt = job.get('prompt_id')
    unavailable = 'Only a queued job can be cancelled. It may already have started.'
    if job['status'] != 'queued' or not prompt:
        raise HTTPException(409, unavailable)
    try:
        async with httpx.AsyncClient(timeout=8, trust_env=False) as client:
            response = await client.get(COMFY + '/queue')
            response.raise_for_status()
            if not any(row[1] == prompt for row in response.json().get('queue_pending', []) if len(row) > 1):
                raise HTTPException(409, unavailable)
            response = await client.post(COMFY + '/queue', json={'delete': [prompt]})
            response.raise_for_status()
            response = await client.get(COMFY + '/queue')
            response.raise_for_status()
            queue = response.json()
            history = await client.get(COMFY + '/history/' + prompt)
            history.raise_for_status()
            active = queue.get('queue_running', []) + queue.get('queue_pending', [])
            if any(row[1] == prompt for row in active if len(row) > 1) or prompt in history.json():
                raise HTTPException(409, unavailable)
    except (httpx.HTTPError, ValueError):
        raise HTTPException(503, 'Could not confirm cancellation with the GPU. Check the queue before retrying.')
    current = get_job(job_id, owner_id)
    if current.get('cancelled'):
        return {'cancelled': True}
    if current['status'] != 'queued':
        raise HTTPException(409, unavailable)
    task = tasks.get(job_id)
    if task:
        task.cancel()
    update(current, 'cancelled', status='failed', cancelled=True, message='You cancelled this queued generation.')
    return {'cancelled': True}


@app.get('/api/media/{job_id}/{index}', dependencies=[Depends(auth)])
async def media(job_id: str, index: int, owner_id: str):
    job = get_job(job_id, owner_id)
    if job['status'] != 'complete' or not 0 <= index < len(job['media']): raise HTTPException(404, 'Media not found')
    return FileResponse(DATA / job_id / f'{index}.mp4', media_type='video/mp4', filename=job['media'][index]['filename'])
