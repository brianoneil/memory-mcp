# Downloads public questions to <dir>/q.json. usage: 1-questions.py <dir>
import sys,random
from huggingface_hub import HfApi,hf_hub_download
import pyarrow.parquet as pq, json
D=sys.argv[1]; api=HfApi(); out=[]
for repo in ['sentence-transformers/gooaq','sentence-transformers/natural-questions','sentence-transformers/squad','sentence-transformers/quora-duplicates','sentence-transformers/hotpotqa']:
    try:
        i=api.dataset_info(repo); fs=[f.rfilename for f in i.siblings if f.rfilename.endswith('.parquet')]
        fs=[f for f in fs if 'triplet' not in f] or fs
        t=pq.read_table(hf_hub_download(repo,fs[0],repo_type='dataset')); col=t.column_names[0]
        x=list({str(q).strip() for q in t[col].to_pylist() if 8<len(str(q))<250}); random.Random(1).shuffle(x); out.append(x[:{'sentence-transformers/gooaq':40000}.get(repo,22000)])
        print(repo,(i.card_data or {}).get('license'),fs[0],col,len(x),x[:2],flush=True)
    except Exception as e: print(repo,'ERR',str(e)[:150],flush=True)
q=list(dict.fromkeys(sum(out,[]))); random.Random(2).shuffle(q); json.dump(q[:100000],open(D+'/q.json','w')); print(len(q[:100000]))
