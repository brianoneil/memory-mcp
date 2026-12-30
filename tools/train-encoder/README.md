# Training the in-worker encoder

`src/encoder.bin` is a small transformer that runs inside the worker, so a search needs no AI call. One pass over a
question gives two vectors: one in EmbeddingGemma's space, compared with memories' EmbeddingGemma vectors, and one of
its own, compared with vectors it made for the memories. It is trained to find the memory that answers a question.

```sh
D=$(mktemp -d)
py() { uv run --no-project --python 3.12 --with transformers --with torch --with numpy --with huggingface_hub --with pyarrow python "$@"; }
py tools/train-encoder/1-questions.py $D       # public questions on every subject
py tools/train-encoder/2-worlds.py $D          # public dialogues, arranged so each set is about the same two people
npx tsx tools/train-encoder/3-facts.mts $D     # memories and questions for each dialogue, about $1.50 of Workers AI
npx tsx tools/train-encoder/4-embed.mts $D     # EmbeddingGemma vectors, about $1
py tools/train-encoder/5-train.py $D START $D/model.pt          # needs a GPU or an Apple chip
py tools/train-encoder/6-export.py $D/model.pt START src/encoder.bin test/encoder-parity.json
npm test && npm run eval -- --tuning           # then recheck the weights and cut-offs in src/search.ts
```

`START` is the model training starts from: any BERT-layout model with 384 dimensions and the uncased English word
pieces. The shipped file used `thenlper/gte-small` (12 layers) and 2,100 steps, 25 minutes on an M-series laptop.
`TaylorAI/gte-tiny` (6 layers) halves the computing and the file, and finds a point or two less.

After changing the model, change `VECTORS` in `src/embed.ts` so every memory is embedded again, and after deploying call
`POST /api/embed-missing` until it returns 0; until then search compares new vectors with old ones. Retrain if
`EMBED_MODEL` or `indexText()` changes. It is English only.

**Never** let LoCoMo conversations 5–9 into training, checkpoint choice or tuning: they are the held-out test. Step 5
reports LoCoMo conversations 0–4 as it goes, but does not train on them.

**Sources.** Starting model: `thenlper/gte-small` (MIT). Questions: the `sentence-transformers` copies of GooAQ,
Natural Questions, SQuAD, Quora Duplicates and HotpotQA; step 1 prints each licence. Dialogues: SODA (CC BY 4.0).
Target vectors: EmbeddingGemma, which has its own terms of use. Memories and questions were written by Gemma 4 26B and
gpt-oss-120b. Check these terms before distributing the weights outside your own deployment.
