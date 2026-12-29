"""Owner-only release staging. No API tokens and no remote execution."""
import hashlib, json, re, sys, urllib.request, urllib.error, pathlib
root=pathlib.Path(__file__).resolve().parent.parent
def stage(name,data):
    assert re.fullmatch(r'[a-zA-Z0-9._-]{1,80}',name) and 0<len(data)<=1700000
    key=(root/'build/private/publish.key').read_text().strip()
    class LocalOnly(urllib.request.HTTPRedirectHandler):
        def redirect_request(self,*args,**kwargs):return None
    req=urllib.request.Request('https://diancan-live.hejieyanghomei520.workers.dev/publish/'+name,data=data,method='PUT',headers={'User-Agent':'DiancanRelease/2.0','Content-Type':'application/octet-stream','Authorization':'Bearer '+key})
    with urllib.request.build_opener(LocalOnly()).open(req,timeout=75) as resp:
        result=json.load(resp);assert result['ok'] and result['bytes']==len(data)
    print(name,len(data),hashlib.sha256(data).hexdigest(),flush=True)
if __name__=='__main__':
    for spec in sys.argv[1:]:
        name,path=spec.split('=',1);stage(name,pathlib.Path(path).read_bytes())
