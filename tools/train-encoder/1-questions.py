"""Downloads public questions to <dir>/questions.json, to teach the encoder to copy EmbeddingGemma on any subject.
usage: 1-questions.py <dir>"""
import json, random, sys
from huggingface_hub import HfApi, hf_hub_download
import pyarrow.parquet as pq

SOURCES = {'gooaq': 40000, 'natural-questions': 22000, 'squad': 22000, 'quora-duplicates': 22000, 'hotpotqa': 22000}

api, questions = HfApi(), []
for name, most in SOURCES.items():
    repo = f'sentence-transformers/{name}'
    info = api.dataset_info(repo)
    files = [f.rfilename for f in info.siblings if f.rfilename.endswith('.parquet')]
    table = pq.read_table(hf_hub_download(repo, next((f for f in files if 'triplet' not in f), files[0]), repo_type='dataset'))
    found = sorted({str(q).strip() for q in table[table.column_names[0]].to_pylist() if 8 < len(str(q)) < 250})
    random.Random(1).shuffle(found)
    questions += found[:most]
    print(repo, 'licence:', (info.card_data or {}).get('license'), len(found[:most]))
questions = list(dict.fromkeys(questions))
random.Random(2).shuffle(questions)
json.dump(questions[:100000], open(f'{sys.argv[1]}/questions.json', 'w'))
