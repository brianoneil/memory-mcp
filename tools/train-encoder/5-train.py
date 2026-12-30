"""Trains one small transformer to find the memory that answers a question.
usage: 5-train.py <dir> <starting model> <out.pt> [steps]

One pass over a question gives two vectors: `gemma`, pulled towards EmbeddingGemma's own query vector and compared with
memories' EmbeddingGemma vectors, and `own`, compared with the vectors this same model makes for memories. Both are
trained inside the full search score, keywords and names included, so they learn what those miss."""
import glob, json, os, random, re, sqlite3, sys, time
import numpy as np, torch, torch.nn as nn, torch.nn.functional as F
from transformers import AutoModel, AutoTokenizer

DIR, INIT, OUT = sys.argv[1:4]
STEPS = int(sys.argv[4]) if len(sys.argv) > 4 else 2100
LR, OWN, QUESTIONS, GENERAL = 3e-4, 256, 192, 256
QUESTION_TOKENS, MEMORY_TOKENS = 26, 112
KEYWORD, NAME = .3, .05
FIRST_DIRECT, KEPT = 192, 8  # first world with direct questions, and worlds of each kind kept out of training
SEED = 0
torch.manual_seed(SEED); random.seed(SEED); np.random.seed(SEED)
dev = 'cuda' if torch.cuda.is_available() else 'mps' if torch.backends.mps.is_available() else 'cpu'

# The same keyword query and names as src/search.ts
STOP = set('''a an the is are was were be been do does did of in on at to for from with and or not what which who whom whose when where why
how i me my we us our you your they them their he she his her it its this that these those can could should would will has have had any
there user'''.split())
NOT_NAMES = set('''What When Where Who Whom Whose Why How Which Did Does Do Is Are Was Were Has Have Had Would Could Can Should Will The A
An In On At If And Or Of For To With'''.split())
def keyword_query(q):
    words = [w for w in re.findall(r'[^\W_]+', q.lower()) if len(w) > 1]
    useful = [w for w in words if w not in STOP]
    return ' OR '.join(f'"{w}"' for w in list(dict.fromkeys(useful or words))[:40])
def names(q): return list(dict.fromkeys(w for w in re.findall(r'\b[A-Z][^\W\d_]+', q) if w not in NOT_NAMES))

def load(path):
    w = json.load(open(path)); n = len(w['docs'])
    v = np.fromfile(path[:-5] + '.f32', np.float32).reshape(-1, 768)
    db = sqlite3.connect(':memory:'); db.execute("create virtual table f using fts5(t, tokenize='porter unicode61')")
    db.executemany('insert into f(rowid, t) values(?, ?)', enumerate(w['docs']))
    known, right = np.zeros((len(w['qs']), n), np.float32), np.zeros((len(w['qs']), n), bool)
    for i, q in enumerate(w['qs']):
        right[i, q['pos']] = True
        if m := keyword_query(q['q']):
            for row, b in db.execute('select rowid, -bm25(f) from f where f match ?', (m,)): known[i, row] += KEYWORD * b / (b + 8)
        if named := names(q['q']): known[i] += NAME * np.array([sum(x in t for x in named) / len(named) for t in w['facts']])
    return {'name': os.path.basename(path)[:-5], 'docs': w['docs'], 'questions': [q['q'] for q in w['qs']],
            'doc': v[:n], 'target': v[n:], 'known': known, 'right': right}

tokenizer = AutoTokenizer.from_pretrained(INIT)
def tokens(texts, width):
    e = tokenizer(texts, truncation=True, max_length=width, padding='max_length', return_tensors='pt')
    return e['input_ids'].to(dev), e['attention_mask'].to(dev)

worlds = [load(f) for f in sorted(glob.glob(f'{DIR}/x/*.json'))]
for w in worlds:
    w['q'], w['d'] = tokens(w['questions'], QUESTION_TOKENS), tokens(w['docs'], MEMORY_TOKENS)
    for k in ('doc', 'target', 'known', 'right'): w[k] = torch.tensor(w[k]).to(dev)
number = lambda w: int(w['name'][5:])
is_kept = lambda w: not w['name'].startswith('train') or number(w) < KEPT or FIRST_DIRECT <= number(w) < FIRST_DIRECT + KEPT
check, train = [w for w in worlds if is_kept(w)], [w for w in worlds if not is_kept(w)]
general = tokens(json.load(open(f'{DIR}/questions.json')), QUESTION_TOKENS)
general_target = F.normalize(torch.tensor(np.fromfile(f'{DIR}/questions.f32', np.float32).reshape(-1, 768)), dim=-1).to(dev)
print(len(train), 'worlds,', sum(len(w['questions']) for w in train), 'questions', flush=True)

class Encoder(nn.Module):
    """Parameter names are read by 6-export.py."""
    def __init__(self):
        super().__init__()
        self.b = AutoModel.from_pretrained(INIT, dtype=torch.float32, use_safetensors=True, add_pooling_layer=False, attn_implementation='eager')
        size = self.b.config.hidden_size
        self.p, self.d = nn.Linear(size, 768), nn.Linear(size, OWN)
        self.ty = nn.Embedding(2, size); nn.init.zeros_(self.ty.weight)  # question or memory
        self.sharpness, self.own_weight = nn.Parameter(torch.tensor(3.)), nn.Parameter(torch.tensor(.5))
    def forward(self, ids, mask, kind):
        hidden = self.b.encoder(self.b.embeddings(input_ids=ids) + self.ty.weight[kind], attention_mask=(1 - mask[:, None, None].float()) * -1e4)[0]
        mask = mask[..., None].float()
        mean = (hidden * mask).sum(1) / mask.sum(1)
        return F.normalize(self.p(mean), dim=-1), F.normalize(self.d(mean), dim=-1)

net = Encoder().to(dev)
groups = [{'params': net.b.parameters(), 'lr': LR}, {'params': [*net.p.parameters(), *net.d.parameters(), *net.ty.parameters()], 'lr': LR * 3},
          {'params': [net.sharpness, net.own_weight], 'lr': 1e-2}]
optimizer = torch.optim.AdamW(groups, weight_decay=.01)
schedule = torch.optim.lr_scheduler.OneCycleLR(optimizer, [g['lr'] for g in groups], total_steps=STEPS + 1, pct_start=.1)

def choose(scores, right):  # any right memory will do
    return (torch.logsumexp(scores, 1) - torch.logsumexp(scores.masked_fill(~right, -1e9), 1)).mean()

@torch.no_grad()
def report(step):
    net.eval(); totals = {}
    for w in check:
        docs = torch.cat([net(w['d'][0][i:i + 64], w['d'][1][i:i + 64], 1)[1] for i in range(0, len(w['docs']), 64)])
        for i in range(0, len(w['questions']), 256):
            gemma, own = net(w['q'][0][i:i + 256], w['q'][1][i:i + 256], 0)
            top = (gemma @ w['doc'].T + net.own_weight * own @ docs.T + w['known'][i:i + 256]).topk(10).indices
            hit = w['right'][i:i + 256].gather(1, top)
            group = re.sub(r'\d+$', '', w['name'])
            group = ('direct' if number(w) >= FIRST_DIRECT else 'broad') if group == 'train' else group
            totals[group] = totals.get(group, 0) + np.array([len(hit), *(int(hit[:, :k].any(1).sum()) for k in (1, 5, 10))])
    print(step, '  '.join(f"{g} {'/'.join(f'{100 * x / v[0]:.1f}' for x in v[1:])}" for g, v in totals.items()), flush=True)
    net.train()

started = time.time()
for step in range(1, STEPS + 1):
    w = random.choice(train)
    some = torch.randperm(len(w['questions']))[:QUESTIONS].to(dev); n = len(some)
    more = torch.randint(0, len(general_target), (GENERAL,)).to(dev)
    gemma, own = net(torch.cat([w['q'][0][some], general[0][more]]), torch.cat([w['q'][1][some], general[1][more]]), 0)
    loss = 2 * (1 - (gemma * torch.cat([w['target'][some], general_target[more]])).sum(-1)).mean()
    first = gemma[:n] @ w['doc'].T + w['known'][some]
    second = own[:n] @ net(*w['d'], 1)[1].T
    right, sharpness = w['right'][some], net.sharpness.exp().clamp(max=30)
    loss = loss + .3 * choose((first + net.own_weight * second) * sharpness, right) + .15 * choose(first * sharpness, right) + .15 * choose(second * 20, right)
    optimizer.zero_grad(); loss.backward(); nn.utils.clip_grad_norm_(net.parameters(), 1.); optimizer.step(); schedule.step()
    if step % max(1, STEPS // 3) == 0: report(f'{step} ({time.time() - started:.0f}s)')
torch.save(net.state_dict(), OUT)
