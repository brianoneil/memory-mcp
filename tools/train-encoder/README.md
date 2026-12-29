# Training the in-worker encoder

`src/encoder.bin` turns a search query into a vector inside the worker, in well under a millisecond, instead of
calling Workers AI. It is a table of word vectors plus one projection, trained to copy the query vectors of
EmbeddingGemma, so it can be compared with memory vectors made by the real model.

```sh
D=$(mktemp -d)
uv run --no-project --python 3.12 --with huggingface_hub --with pyarrow python tools/train-encoder/1-questions.py $D
npx tsx tools/train-encoder/2-embed.mts $D
uv run --no-project --python 3.12 --with model2vec --with torch python tools/train-encoder/3-train.py $D 256 20
cp $D/encoder256.bin src/encoder.bin && cp $D/parity256.json test/encoder-parity.json
npm test && npm run eval   # then recheck MIN_SCORE, WEAK_SCORE and SIMILAR_THRESHOLD
```

Retrain if `EMBED_MODEL` changes. It is English only.

**Sources.** Word pieces and starting vectors: `minishlab/potion-base-8M`. Training questions: the
`sentence-transformers` copies of GooAQ, Natural Questions, SQuAD, Quora Duplicates and HotpotQA. Target
vectors: EmbeddingGemma, which has its own terms of use. Step 1 prints each dataset's licence; check those and
the Gemma terms before distributing the weights outside your own deployment.
