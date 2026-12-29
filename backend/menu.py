from stage import root,stage
from concurrent.futures import ThreadPoolExecutor
import json, pathlib,sys
p=pathlib.Path(sys.argv[1])/'data/index/lookup'
rows=[{} for _ in range(16)]
for f in p.glob('*.json'):
    for r in json.loads(f.read_bytes()):
        im=r[3] or ''
        if im and not im.startswith(('https://','http://','static/')): im='static/images/recipes/'+im.lstrip('/')
        rows[int(r[0])%16][r[0]]=[r[1],im if not im.startswith('http') else '']
assert sum(map(len,rows))==199041
def send(i):stage('menu-'+str(i),json.dumps(rows[i],separators=(',',':'),ensure_ascii=False).encode())
with ThreadPoolExecutor(3) as pool:list(pool.map(send,range(16)))
