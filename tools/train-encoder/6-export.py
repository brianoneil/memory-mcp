"""Packs trained weights into src/encoder.bin (int8, one scale per row) and writes reference outputs for the tests.
usage: export.py <model.pt> <starting model> <encoder.bin> <parity.json>"""
import sys, json, struct, numpy as np, torch, torch.nn.functional as F
from transformers import AutoConfig, AutoTokenizer, AutoModel

# Questions were trained at 26 tokens or fewer; the worker allows longer ones, such as a task description
QUERY_TOKENS, MEMORY_TOKENS = 64, 112

def squeeze(x):
    """What the worker does to each token before a matrix multiplication: whole numbers from 0 to 127."""
    lo, hi = x.amin(-1, keepdim=True).clamp(max=0), x.amax(-1, keepdim=True).clamp(min=0)
    step = ((hi - lo) / 127).clamp(min=1e-9); zero = torch.round(-lo / step)
    return step * (torch.clamp(torch.round(x / step + zero), 0, 127) - zero)

def main(model, INIT, out, parity):
    sd = torch.load(model, map_location='cpu', weights_only=True)
    cfg, tk = AutoConfig.from_pretrained(INIT), AutoTokenizer.from_pretrained(INIT)
    layers = 1 + max(int(k.split('.')[3]) for k in sd if k.startswith('b.encoder.layer.'))
    n = lambda k: sd[k].float().numpy()
    floats, packed, quantised = [], [], {}
    def vec(x): floats.append(np.asarray(x, np.float32).ravel())
    def mat(k):
        w = n(k); s = np.abs(w).max(1) / 127 + 1e-12; q = np.round(w / s[:, None]).astype(np.int8)
        floats.append(s.astype(np.float32)); packed.append(q); quantised[k] = torch.tensor(q * s[:, None]).float()
        return q.sum(1, dtype=np.int64) * s
    def dense(k): vec(mat(k + '.weight')); vec(n(k + '.bias'))
    # The loader in src/encoder.ts reads things in exactly this order: all floats, then all int8 matrices
    mat('b.embeddings.word_embeddings.weight')
    vec(n('b.embeddings.position_embeddings.weight')[:MEMORY_TOKENS] + n('b.embeddings.token_type_embeddings.weight')[0])
    vec(n('ty.weight'))
    vec(n('b.embeddings.LayerNorm.weight')); vec(n('b.embeddings.LayerNorm.bias'))
    for i in range(layers):
        p = f'b.encoder.layer.{i}.'
        for m in ['attention.self.query', 'attention.self.key', 'attention.self.value', 'attention.output.dense']: dense(p + m)
        vec(n(p + 'attention.output.LayerNorm.weight')); vec(n(p + 'attention.output.LayerNorm.bias'))
        for m in ['intermediate.dense', 'output.dense']: dense(p + m)
        vec(n(p + 'output.LayerNorm.weight')); vec(n(p + 'output.LayerNorm.bias'))
    for m in ['p', 'd']: dense(m)
    vocab = [None] * cfg.vocab_size
    for w, i in tk.get_vocab().items(): vocab[i] = w
    head = json.dumps({'vocab': vocab, 'dim': cfg.hidden_size, 'layers': layers, 'heads': cfg.num_attention_heads, 'inner': cfg.intermediate_size,
                       'out': sd['p.weight'].shape[0], 'own': sd['d.weight'].shape[0], 'positions': MEMORY_TOKENS, 'queryTokens': QUERY_TOKENS}).encode()
    head += b' ' * (-(len(head) + 4) % 4)
    with open(out, 'wb') as f:
        f.write(struct.pack('<I', len(head)) + head)
        for x in floats: f.write(x.tobytes())
        for x in packed: f.write(x.tobytes())
    # Reference outputs from the same rounded weights the worker will use
    full = {k: quantised.get(k, v.float()) for k, v in sd.items()}
    net = AutoModel.from_pretrained(INIT, dtype=torch.float32, add_pooling_layer=False, use_safetensors=True); net.encoder.layer = net.encoder.layer[:layers]
    net.load_state_dict({k[2:]: v for k, v in full.items() if k.startswith('b.')}); net.eval()
    for m in net.modules():
        if isinstance(m, torch.nn.Linear): m.register_forward_pre_hook(lambda m, a: (squeeze(a[0]),))
    texts = ['What theme does the user like?', "Mia's school — café, naïve", 'E4032 p95 dark-mode', '日本語 test', 'unbelievableness xqzzyv 🎉',
             'Caroline went hiking.\n8 May 2023\nMelanie: How was it?\nCaroline: Lovely, we saw the lake & had a picnic! ' * 3]
    cases = []
    with torch.no_grad():
        for t in texts:
            for kind, width in (('query', QUERY_TOKENS), ('memory', MEMORY_TOKENS)):
                ids = tk(t, truncation=True, max_length=width, return_tensors='pt')['input_ids']
                h = net.encoder(net.embeddings(input_ids=ids) + full['ty.weight'][int(kind == 'memory')])[0].mean(1)
                v = lambda m: F.normalize(F.linear(squeeze(h), full[m + '.weight'], full[m + '.bias']), dim=-1)[0].numpy().round(4).tolist()
                cases.append({'text': t, 'kind': kind, 'ids': ids[0].tolist(), 'gemma': v('p'), 'own': v('d')})
    json.dump(cases, open(parity, 'w'), ensure_ascii=False)

if __name__ == '__main__': main(*sys.argv[1:])
