import asyncio
import importlib.util
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch
from uuid import uuid4

from fastapi.testclient import TestClient

TEST_ROOT = (Path(__file__).resolve().parent.parent / 'work').resolve()
TEST_ROOT.mkdir(exist_ok=True)
TEMP = tempfile.TemporaryDirectory(dir=TEST_ROOT)
os.environ['JOSHBOX_DATA_DIR'] = TEMP.name
os.environ['VIDEO_PROXY_TOKEN'] = 'test-only-token-not-a-production-secret-123456789'
spec = importlib.util.spec_from_file_location('joshbox_proxy', Path(__file__).with_name('app.py'))
proxy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(proxy)

GRAPH = {'1': {'class_type':'LoadImage','inputs':{'image':'$image'}}, '2':{'class_type':'MiniMaxH3ImageToVideo','inputs':{'prompt':'$prompt','width':'$width','height':'$height','length':'$frames','first_frame':['1',0]}}, '3':{'class_type':'SaveVideo','inputs':{'filename_prefix':'video/JoshBox','video':['2',0]}}}
workflow_path = Path(TEMP.name)/'quality.json'
workflow_path.write_text(json.dumps(GRAPH))
os.environ['WORKFLOW_QUALITY_PATH'] = str(workflow_path)

def fixture_object_info(graph):
    from workflow_readiness import LOADER_KEYS
    schema = {}
    for node in graph.values():
        inputs = schema.setdefault(node['class_type'], {'input': {'optional': {}}})['input']['optional']
        for key, value in node['inputs'].items():
            if key in LOADER_KEYS:
                choices = inputs.setdefault(key, [[]])[0]
                if value not in choices:
                    choices.append(value)
    return schema


class Reply:
    def __init__(self,data): self.data=data; self.status_code=200
    def json(self): return self.data
    def raise_for_status(self): pass

class OutputStream:
    async def __aenter__(self): return self
    async def __aexit__(self,*args): pass
    def raise_for_status(self): pass
    async def aiter_bytes(self): yield b'\x00\x00\x00\x18ftypmp42test-output'

class ComfyFixture:
    submits=0
    object_info=fixture_object_info(GRAPH)
    def __init__(self,*args,**kwargs): pass
    async def __aenter__(self): return self
    async def __aexit__(self,*args): pass
    async def post(self,url,**kwargs):
        if url.endswith('/upload/image'): return Reply({'name':'source.png','subfolder':''})
        self.__class__.submits+=1
        self.__class__.last_graph=kwargs['json']['prompt']
        return Reply({'prompt_id':'fixture-prompt'})
    async def get(self,url,**kwargs):
        if url.endswith('/object_info'): return Reply(self.object_info)
        if url.endswith('/system_stats'): return Reply({'devices':[{'name':'Test GPU fixture'}]})
        return Reply({'fixture-prompt':{'status':{'completed':True,'status_str':'success'},'outputs':{'9':{'videos':[{'filename':'result.mp4','type':'output','subfolder':'video'}]}}}})
    def stream(self,*args,**kwargs): return OutputStream()

class ProxyTests(unittest.TestCase):
    def settings(self,**changes):
        return {'request_id':str(uuid4()),'owner_id':'test-owner','prompt':'A breeze through a forest','mode':'quality','model':'minimax_h3','width':1024,'height':576,'frames':124,'fps':24,'steps':20,'seed':42,**changes}

    def test_auth_and_missing_fast_profile(self):
        with TestClient(proxy.app) as client:
            self.assertEqual(client.get('/api/capabilities').status_code,401)
            self.assertEqual(client.get('/healthz').status_code,200)
        with self.assertRaises(proxy.HTTPException): proxy.template_for('fast')
        with self.assertRaises(proxy.HTTPException): proxy.template_for('quality','wan22_14b')

    def test_healthz_reports_the_non_secret_deployment_identity(self):
        with patch.dict(os.environ,{'JOSHBOX_DEPLOYMENT_ID':'joshbox-gcp'}):
            with TestClient(proxy.app) as client:
                body=client.get('/healthz').json()
        self.assertEqual(body['deployment'],'joshbox-gcp')
        self.assertTrue(body['running'])
        # The identity is an identifier, never a credential.
        self.assertNotIn('token',json.dumps(body).lower())

    def test_grid_and_graph_mapping(self):
        settings=proxy.Settings(**self.settings())
        with patch.object(proxy.httpx, 'AsyncClient', ComfyFixture):
            graph=asyncio.run(proxy.workflow(settings,'uploaded.png'))
            self.assertEqual(graph['1']['inputs']['image'],'uploaded.png')
            self.assertEqual(graph['2']['inputs']['length'],124)
            self.assertEqual(GRAPH['1']['inputs']['image'],'$image')
            with self.assertRaises(proxy.HTTPException): asyncio.run(proxy.workflow(proxy.Settings(**self.settings(frames=120)),'image.png'))
            with self.assertRaises(proxy.HTTPException): asyncio.run(proxy.workflow(proxy.Settings(**self.settings(fps=16)),'image.png'))

    def test_h3_ending_image_is_optional_and_uses_the_native_last_frame(self):
        graph=json.loads((Path(__file__).parent.parent/'workflows/minimax-h3-quality.json').read_text())
        info=fixture_object_info(graph)
        info['MiniMaxH3ImageToVideo']['input']['optional']['last_frame']=['IMAGE']
        with patch.object(proxy,'template_for',return_value=graph), patch.object(proxy,'installed_nodes',return_value=info):
            settings=proxy.Settings(**self.settings())
            normal=asyncio.run(proxy.workflow(settings,'start.png'))
            ending=asyncio.run(proxy.workflow(settings,'start.png','end.png'))
            self.assertNotIn('last_frame', normal['104']['inputs'])
            self.assertNotIn('126', normal)
            self.assertEqual(ending['104']['inputs']['last_frame'],['126',0])
            self.assertEqual(ending['126']['inputs']['image'],'end.png')
            self.assertEqual(ending['91']['inputs']['audio'],['23',0])
            del info['MiniMaxH3ImageToVideo']['input']['optional']['last_frame']
            with self.assertRaisesRegex(proxy.HTTPException,'lacks an ending-frame input'):
                asyncio.run(proxy.workflow(settings,'start.png','end.png'))

    def test_stale_weight_or_node_cannot_submit(self):
        graph={**GRAPH,'4':{'class_type':'UNETLoader','inputs':{'unet_name':'missing.safetensors'}}}
        info={**ComfyFixture.object_info,'UNETLoader':{'input':{'required':{'unet_name':[['other.safetensors']]}}}}
        with patch.object(proxy, 'template_for', return_value=graph), patch.object(ComfyFixture, 'object_info', info), patch.object(proxy.httpx, 'AsyncClient', ComfyFixture):
            settings=proxy.Settings(**self.settings())
            with self.assertRaisesRegex(proxy.HTTPException, 'Model file: missing.safetensors'):
                asyncio.run(proxy.workflow(settings,'uploaded.png'))
            capability=proxy.graph_capability(graph,proxy.read_catalog(),'minimax_h3','quality',info)
            self.assertFalse(capability['ready'])
            del info['UNETLoader']
            with self.assertRaisesRegex(proxy.HTTPException, 'Node: UNETLoader'):
                asyncio.run(proxy.workflow(settings,'uploaded.png'))

    def test_sse_completion_is_saved_and_retries_do_not_resubmit(self):
        settings=self.settings(); headers={'Authorization':'Bearer '+os.environ['VIDEO_PROXY_TOKEN']}
        ComfyFixture.submits=0
        with patch.object(proxy.httpx,'AsyncClient',ComfyFixture),patch.object(proxy.websockets,'connect',AsyncMock(side_effect=OSError('Fixture uses history fallback'))):
            with TestClient(proxy.app) as client:
                response=client.post('/api/generate',headers=headers,data={'settings':json.dumps(settings)},files={'image':('source.png',b'\x89PNG\r\n\x1a\nfixture','image/png')})
                self.assertEqual(response.status_code,200);self.assertIn('event: completed',response.text)
                self.assertEqual(ComfyFixture.submits,1)
                job=client.get('/api/jobs/'+settings['request_id'],params={'owner_id':'test-owner'},headers=headers)
                self.assertEqual(job.json()['status'],'complete')
                saved=client.get('/api/media/'+settings['request_id']+'/0',params={'owner_id':'test-owner'},headers=headers)
                self.assertEqual(saved.status_code,200);self.assertGreater(len(saved.content),12)
                denied=client.get('/api/media/'+settings['request_id']+'/0',params={'owner_id':'another-owner'},headers=headers)
                self.assertEqual(denied.status_code,404)
                retry=client.post('/api/generate',headers=headers,data={'settings':json.dumps(settings)})
                self.assertEqual(retry.status_code,200);self.assertIn('event: completed',retry.text)
                self.assertEqual(ComfyFixture.submits,1)

    def test_full_gpu_queue_rejects_another_submission(self):
        first='different-fixture-owner'
        with patch.object(proxy.httpx,'AsyncClient',ComfyFixture), TestClient(proxy.app) as client:
            for status in ('running','queued','queued'):
                proxy.DB.execute('INSERT INTO jobs VALUES (?,?,?,?)',(str(uuid4()),first,status,'{}'))
            proxy.DB.commit()
            try:
                headers={'Authorization':'Bearer '+os.environ['VIDEO_PROXY_TOKEN']}
                response=client.post('/api/generate',headers=headers,data={'settings':json.dumps(self.settings())},files={'image':('source.png',b'\x89PNG\r\n\x1a\nfixture','image/png')})
                self.assertEqual(response.status_code,409)
            finally:
                proxy.DB.execute('DELETE FROM jobs WHERE owner=?',(first,))
                proxy.DB.commit()

    def test_another_generation_is_accepted_while_first_is_running(self):
        owner='queue-fixture-owner'
        first=str(uuid4())
        with patch.object(proxy.httpx,'AsyncClient',ComfyFixture),patch.object(proxy.websockets,'connect',AsyncMock(side_effect=OSError('History fallback'))),TestClient(proxy.app) as client:
            proxy.DB.execute('INSERT INTO jobs VALUES (?,?,?,?)',(first,owner,'running','{}'));proxy.DB.commit()
            try:
                headers={'Authorization':'Bearer '+os.environ['VIDEO_PROXY_TOKEN']}
                response=client.post('/api/generate',headers=headers,data={'settings':json.dumps(self.settings(owner_id=owner))},files={'image':('source.png',b'\x89PNG\r\n\x1a\nfixture','image/png')})
                self.assertEqual(response.status_code,200)
                self.assertIn('event: completed',response.text)
                self.assertEqual(proxy.DB.execute('SELECT status FROM jobs WHERE id=?',(first,)).fetchone()[0],'running')
            finally:
                proxy.DB.execute('DELETE FROM jobs WHERE owner=?',(owner,));proxy.DB.commit()

    def test_disconnected_receipt_recovers_inputs_and_never_repeats_an_ambiguous_prompt(self):
        from io import BytesIO
        from starlette.datastructures import FormData, UploadFile

        settings = self.settings()
        job_id, owner = settings['request_id'], settings['owner_id']
        accepted = b'\x89PNG\r\n\x1a\nfixture'

        class LostReceipt(ComfyFixture):
            prompts = 0

            async def post(self, url, **kwargs):
                if url.endswith('/upload/image'):
                    assert kwargs['files']['image'][1] == accepted
                    return await super().post(url, **kwargs)
                self.__class__.prompts += 1
                raise OSError('Comfy accepted the request, but the reply was lost')

            async def get(self, url, **kwargs):
                if url.endswith('/queue'):
                    return Reply({'queue_running': [[1, 'fixture-prompt', {}, {'client_id': job_id}]]})
                return await super().get(url, **kwargs)

        async def scenario():
            request = AsyncMock()
            request.headers = {}
            request.form.return_value = FormData([
                ('settings',json.dumps(settings)),
                ('image',UploadFile(BytesIO(accepted),filename='source.png')),
            ])
            with patch.object(proxy, 'start_task'):
                response = await proxy.generate(request)
                stream = response.body_iterator
                self.assertIn('submitting', await anext(stream))
                await stream.aclose()
            self.assertEqual(proxy.pending_input(job_id)[0][1], accepted)

            # Simulate the old worker exiting before its first task ran.
            # Startup recovers the payload from the database with no client.
            proxy.start_task(proxy.get_job(job_id,owner))
            await proxy.tasks[job_id]
            job = proxy.get_job(job_id,owner)
            self.assertEqual(job['status'],'uncertain')
            self.assertTrue(job['submission_started'])
            self.assertEqual(proxy.pending_input(job_id),(None,None))

            # The next run can find the already-issued prompt and archive its output.
            proxy.start_task(job)
            await proxy.tasks[job_id]
            job = proxy.get_job(job_id,owner)
            self.assertEqual(job['status'],'complete')
            self.assertEqual(LostReceipt.prompts,1)
            mp4=(proxy.DATA / job_id / '0.mp4').read_bytes()
            self.assertEqual(job['media'][0]['bytes'],len(mp4))
            self.assertEqual(job['media'][0]['sha256'],proxy.hashlib.sha256(mp4).hexdigest())

        with patch.object(proxy.httpx,'AsyncClient',LostReceipt), patch.object(
            proxy.websockets,'connect',AsyncMock(side_effect=OSError('History fallback'))
        ):
            asyncio.run(scenario())

    def test_progress_websocket_reconnects_to_the_same_prompt(self):
        from itertools import count
        from types import SimpleNamespace

        class ReconnectFixture(ComfyFixture):
            polls = 0

            async def get(self, url, **kwargs):
                if '/history/' in url:
                    self.__class__.polls += 1
                    if self.polls == 1:
                        return Reply({})
                return await super().get(url, **kwargs)

        settings = self.settings()
        job_id = settings['request_id']
        job = {'id':job_id, 'status':'running', 'prompt_id':'fixture-prompt', 'submission_started':True}
        with proxy.DB:
            proxy.DB.execute('INSERT INTO jobs VALUES (?,?,?,?)', (job_id, settings['owner_id'], 'running', json.dumps(job)))
        broken = AsyncMock()
        broken.recv.side_effect = OSError('WebSocket disconnected')
        recovered = AsyncMock()
        recovered.recv.return_value = json.dumps({'type':'progress', 'data':{'prompt_id':'fixture-prompt', 'value':2, 'max':4}})
        connect = AsyncMock(side_effect=[broken, recovered])
        clock = SimpleNamespace(monotonic=lambda: next(ticks), time=proxy.time.time)
        ticks = count(0, 6)
        with patch.object(proxy.httpx, 'AsyncClient', ReconnectFixture), patch.object(proxy.websockets, 'connect', connect), patch.object(proxy, 'time', clock):
            asyncio.run(proxy.run_job(job))
        self.assertEqual(connect.await_count, 2)
        self.assertEqual(connect.await_args_list[0].args, connect.await_args_list[1].args)
        self.assertEqual(job['status'], 'complete')
        self.assertEqual((job['step'], job['total']), (2, 4))

    def test_cancel_only_deletes_the_owned_pending_prompt(self):
        owner='cancel-test-owner'
        job_id=str(uuid4())

        class QueueFixture(ComfyFixture):
            pending=[[2,'queued-prompt'], [3,'unrelated-prompt']]
            running=[[1,'running-prompt']]
            requested=[]

            async def get(self,url,**kwargs):
                if url.endswith('/queue'):
                    return Reply({'queue_pending':self.pending,'queue_running':self.running})
                return Reply({})

            async def post(self,url,**kwargs):
                self.requested.append(kwargs['json'])
                self.pending[:]=[row for row in self.pending if row[1] not in kwargs['json']['delete']]
                return Reply({})

        with patch.object(proxy.httpx,'AsyncClient',QueueFixture), TestClient(proxy.app) as client:
            job={'id':job_id,'status':'queued','prompt_id':'running-prompt'}
            proxy.DB.execute('INSERT INTO jobs VALUES (?,?,?,?)',(job_id,owner,'queued',json.dumps(job)))
            proxy.DB.commit()
            try:
                path=f'/api/jobs/{job_id}/cancel'
                headers={'Authorization':'Bearer '+os.environ['VIDEO_PROXY_TOKEN']}
                self.assertEqual(client.post(path,params={'owner_id':owner}).status_code,401)
                self.assertEqual(client.post(path,headers=headers,params={'owner_id':'other'}).status_code,404)
                self.assertEqual(client.post(path,headers=headers,params={'owner_id':owner}).status_code,409)
                self.assertEqual(QueueFixture.requested,[])
                proxy.update(job,'status',prompt_id='queued-prompt')
                for _ in range(2):
                    result=client.post(path,headers=headers,params={'owner_id':owner})
                    self.assertEqual(result.status_code,200,result.text)
                    self.assertTrue(result.json()['cancelled'])
                self.assertEqual(QueueFixture.requested,[{'delete':['queued-prompt']}])
                self.assertEqual(QueueFixture.pending,[[3,'unrelated-prompt']])
                self.assertEqual(QueueFixture.running,[[1,'running-prompt']])
            finally:
                proxy.DB.execute('DELETE FROM jobs WHERE id=?',(job_id,))
                proxy.DB.commit()

    def test_same_owner_can_hold_separate_queue_receipts(self):
        owner='active-fixture-owner'
        ids=[str(uuid4()),str(uuid4())]
        try:
            for job_id,status in zip(ids,('running','queued')):
                proxy.DB.execute('INSERT INTO jobs VALUES (?,?,?,?)',(job_id,owner,status,'{}'))
            proxy.DB.commit()
            self.assertEqual(proxy.DB.execute('SELECT count(*) FROM jobs WHERE owner=?',(owner,)).fetchone()[0],2)
            with self.assertRaises(proxy.sqlite3.IntegrityError):
                proxy.DB.execute('INSERT INTO jobs VALUES (?,?,?,?)',(ids[0],owner,'queued','{}'))
            proxy.DB.rollback()
        finally:
            proxy.DB.execute('DELETE FROM jobs WHERE owner=?',(owner,));proxy.DB.commit()

def tearDownModule():
    proxy.DB.close()
    assert Path(TEMP.name).resolve().is_relative_to(TEST_ROOT)
    TEMP.cleanup()

if __name__=='__main__': unittest.main()
