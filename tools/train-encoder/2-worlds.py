"""Builds <dir>/worlds.json from SODA, a public set of everyday dialogues. A "world" is 30 dialogues whose speakers are
renamed to the same two people, so finding the right memory in it is as hard as in one agent's real memory.
usage: 2-worlds.py <dir>"""
import json, random, re, sys
from huggingface_hub import HfApi, hf_hub_download
import pyarrow.parquet as pq

PER_WORLD, MOST = 30, 700
NAMES = '''Maya Owen Priya Lucas Hannah Diego Aisha Felix Nora Theo Ingrid Marcus Leila Oscar Tessa Rohan Bianca Elliot Yuki Callum
Fatima Hugo Greta Jamal Simone Victor Anya Dominic Chloe Rafael Zoe Wesley Mei Patrick Naomi Stefan Carmen Isaac Freya Malik Ruth Andre
Lena Curtis Olive Bruno Vera Kenji Paula Tariq Sofia Grant Amara Leon Daphne Nikolai June Emmett Rosa Silas Ivy Conrad Helen Mateo Quinn
Abby Gordon Selma Travis Keiko Neil Brianna Omar Judith Caleb Renata Dean Miriam Kofi Alice'''.split()
ROLES = set('''Dad Mom Teacher Doctor Friend Boss Mother Father Grandma Grandpa Officer Coach Principal Stranger Manager Neighbor Brother
Sister Customer Clerk Police Nurse'''.split())

info = HfApi().dataset_info('allenai/soda')
print('licence:', (info.card_data or {}).get('license'))
rows = []
for f in info.siblings:
    if 'valid' in f.rfilename or 'test' in f.rfilename:
        rows += pq.read_table(hf_hub_download('allenai/soda', f.rfilename, repo_type='dataset')).to_pylist()
rnd = random.Random(5)
rnd.shuffle(rows)
usable = [r for r in rows if len(set(r['speakers'])) == 2 and 6 <= len(r['dialogue']) <= 16
          and all(re.fullmatch('[A-Z][a-z]+', s) and s not in ROLES for s in r['speakers'])]
pairs = [(a, b) for a in NAMES for b in NAMES if a < b]
rnd.shuffle(pairs)
worlds = []
for w in range(min(MOST, len(usable) // PER_WORLD)):
    a, b = pairs[w]
    dialogues = []
    for r in usable[w * PER_WORLD:(w + 1) * PER_WORLD]:
        old = list(dict.fromkeys(r['speakers']))
        new = dict(zip(old, (a, b) if rnd.random() < .5 else (b, a)))
        rename = lambda text: re.sub(r'\b(' + '|'.join(old) + r')\b', lambda m: new[m[1]], text)
        dialogues.append([{'s': new[s], 't': rename(t)} for s, t in zip(r['speakers'], r['dialogue'])])
    worlds.append({'a': a, 'b': b, 'd': dialogues})
json.dump(worlds, open(f'{sys.argv[1]}/worlds.json', 'w'))
print(len(worlds), 'worlds')
