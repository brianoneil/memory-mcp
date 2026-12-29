# Trains the encoder and writes encoder<dim>.bin (what src/encoder.ts loads) and parity<dim>.json.
# usage: 3-train.py <dir> <dim> <epochs>
import sys,json,time,re,sqlite3,numpy as np,torch,torch.nn as nn,torch.nn.functional as F
from model2vec import StaticModel
D=sys.argv[1]; dim=int(sys.argv[2]); epochs=int(sys.argv[3]); torch.manual_seed(0)
dev='mps' if torch.backends.mps.is_available() else 'cpu'
q=json.load(open(D+'/q.json')); Y=np.fromfile(D+'/v.f32',dtype=np.float32).reshape(-1,768); q=q[:len(Y)]
ok=np.linalg.norm(Y,axis=1)>0; Y=Y/np.maximum(np.linalg.norm(Y,axis=1,keepdims=True),1e-9)
m=StaticModel.from_pretrained('minishlab/potion-base-8M'); tk=m.tokenizer; V=m.embedding.shape[0]
unk=tk.token_to_id('[UNK]')
def toks(ts): return [[i for i in e.ids if i!=unk][:128] or [unk] for e in tk.encode_batch(ts,add_special_tokens=False)]
T=toks(q); idx=np.where(ok)[0]; val=idx[-2000:]; tr=idx[:-2000]; print('train',len(tr),'dev',dev,'vocab',V)
class M(nn.Module):
    def __init__(s):
        super().__init__(); e=torch.tensor(m.embedding).float()
        s.E=nn.EmbeddingBag(V,dim,mode='sum'); s.P=nn.Linear(dim,768,bias=True)
        init=torch.zeros(V,dim); init[:,:min(dim,256)]=e[:,:min(dim,256)]
        if dim>256: init[:,256:]=torch.randn(V,dim-256)*e.std()*.3
        s.E.weight.data=init
    def forward(s,ids,off): return F.normalize(s.P(F.normalize(s.E(ids,off),dim=-1)),dim=-1)
net=M().to(dev)
def bag(ii):
    a=[T[i] for i in ii]; o=np.cumsum([0]+[len(x) for x in a[:-1]]); return torch.tensor(np.concatenate(a),dtype=torch.long).to(dev),torch.tensor(o,dtype=torch.long).to(dev)
yt=torch.tensor(Y); B=1024; steps=epochs*(len(tr)//B)
opt=torch.optim.Adam([{'params':net.E.parameters(),'lr':2e-3},{'params':net.P.parameters(),'lr':2e-3}]); sch=torch.optim.lr_scheduler.OneCycleLR(opt,[6e-3,3e-3],total_steps=steps)
sets=json.load(open(D+'/dev.json')); stop=set('a an the is are was were be been do does did of in on at to for from with and or not what which who whom whose when where why how i me my we us our you your they them their he she his her it its this that these those can could should would will has have had any there user'.split())
def fq(s):
    w=[x for x in re.findall(r'[^\W_]+',s.lower()) if len(x)>1]; b=[x for x in w if x not in stop]; return ' OR '.join(f'"{x}"' for x in dict.fromkeys(b or w))
db=sqlite3.connect(':memory:'); db.execute("create virtual table f using fts5(id unindexed,g unindexed,t,tokenize='porter unicode61')")
for g,s in enumerate(sets):
    db.executemany('insert into f values(?,?,?)',[(i,g,t) for i,t in enumerate(s['docs'])])
for g,s in enumerate(sets):
    s['dv']=np.array(s['dv'],dtype=np.float32); s['qv']=np.array(s['qv'],dtype=np.float32); s['K']=np.zeros((len(s['qs']),len(s['docs']))); s['T']=toks([x['q'] for x in s['qs']])
    for i,x in enumerate(s['qs']):
        if fq(x['q']):
            for id,b in db.execute('select id,-bm25(f) from f where f match ? and g=? order by bm25(f) limit 50',(fq(x['q']),g)): s['K'][i,id]=b
def enc(tt):
    o=np.cumsum([0]+[len(x) for x in tt[:-1]]); 
    with torch.no_grad(): return net(torch.tensor(np.concatenate(tt),dtype=torch.long).to(dev),torch.tensor(o,dtype=torch.long).to(dev)).cpu().numpy()
def score(get,w,c=8):
    out={}
    for s in sets:
        sc=get(s)@s['dv'].T+w*s['K']/(s['K']+c); r=np.argsort(-sc,axis=1); o=out.setdefault(s['lab'],[0,0,0,0])
        for i,x in enumerate(s['qs']):
            if not x['want']: continue
            h=[j in x['want'] for j in r[i][:10]]; o[0]+=1;o[1]+=h[0];o[2]+=any(h[:5]);o[3]+=any(h)
    return ' '.join(k+' '+'/'.join(f'{100*x/v[0]:.1f}' for x in v[1:]) for k,v in out.items())
for w in (0,.2): print('REAL gemma w',w,score(lambda s:s['qv'],w))
t0=time.time(); step=0
for ep in range(epochs):
    p=np.random.permutation(tr)
    for i in range(0,len(p)-B+1,B):
        ii=p[i:i+B]; y=yt[ii].to(dev); out=net(*bag(ii)); 
        l=(1-(out*y).sum(-1)).mean()+0.1*F.mse_loss(out@out.T*5,y@y.T*5)
        opt.zero_grad(); l.backward(); opt.step(); sch.step(); step+=1
    if ep%max(1,epochs//4)==0 or ep==epochs-1:
        vc=float((enc([T[i] for i in val])*Y[val]).sum(-1).mean()); print(f'ep {ep} val cos {vc:.3f} {time.time()-t0:.0f}s |',score(lambda s:enc(s['T']),0),'| w.2',score(lambda s:enc(s['T']),.2),flush=True)
for w in (.1,.3,.4,.5): print('w',w,score(lambda s:enc(s['T']),w))
torch.save(net.state_dict(),f'{D}/net{dim}.pt')
# ---- export: int8 rows with a per-row scale, then re-score exactly what ships
W=net.E.weight.detach().cpu().numpy(); P=net.P.weight.detach().cpu().numpy(); b=net.P.bias.detach().cpu().numpy()
sc=np.abs(W).max(1)/127+1e-12; Q=np.round(W/sc[:,None]).astype(np.int8); ps=np.abs(P).max(1)/127+1e-12; PQ=np.round(P/ps[:,None]).astype(np.int8)
vocab=tk.get_vocab(); words=[None]*V
for w,i in vocab.items(): words[i]=w
head=json.dumps({'vocab':words,'dim':dim,'out':768}).encode(); head+=b' '*((4-len(head)%4)%4)
blob=np.array([len(head)],dtype=np.uint32).tobytes()+head+sc.astype(np.float32).tobytes()+ps.astype(np.float32).tobytes()+b.astype(np.float32).tobytes()+Q.tobytes()+PQ.tobytes()
open(f'{D}/encoder{dim}.bin','wb').write(blob); import gzip; print('bytes',len(blob),'gz',len(gzip.compress(blob,6)))
def encq(tt):
    x=np.stack([(Q[t]*sc[t][:,None]).sum(0) for t in tt]); x/=np.linalg.norm(x,axis=1,keepdims=True)+1e-9; y=x@(PQ*ps[:,None]).T+b; return y/np.linalg.norm(y,axis=1,keepdims=True)
print('INT8',dim,score(lambda s:encq(s['T']),.2))
tests=['What theme does the user like?',"Mia's school — café, naïve","E4032 p95 dark-mode","日本語 test","unbelievableness xqzzyv"]
json.dump([{'t':t,'ids':toks([t])[0],'v':encq(toks([t]))[0][:8].tolist()} for t in tests],open(f'{D}/parity{dim}.json','w'))
