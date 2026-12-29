"""Create independent random initial credentials. Only password verifiers are staged."""
from stage import root,stage
import secrets,json,hashlib,os
os.umask(0o077)
folder=root/'build/private'
out=folder/'initial.txt'
if not out.exists():
    with out.open('x') as f:
        f.write('菜谱小站 2.0 · 私密账号清单\n请只把每个人自己的账号和口令单独交给本人。请勿发布、提交到仓库或整份转发。\n\n')
        for name in ['liziwei626']+['can%02d'%i for i in range(1,11)]:
            p=secrets.token_urlsafe(15);f.write(f'{name}\t{p}\n')
def verifier(name,pw):
    salt=secrets.token_bytes(16)
    return [name,'admin' if name=='liziwei626' else 'user',salt.hex(),hashlib.pbkdf2_hmac('sha256',pw.encode(),salt,100000,32).hex()]
vf=folder/'seed.json'
if not vf.exists():
    rows=[verifier(*line.split('\t')) for line in out.read_text().splitlines() if '\t' in line]
    assert len(rows)==11
    vf.write_text(json.dumps(rows))
stage('seed.json',vf.read_bytes())
