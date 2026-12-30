// Turns a dialogue into memories plus questions they answer: the training data for the query encoder.
export interface Turn { s: string; t: string }
export interface Item { turn: number; fact: string; qs: string[] }

const BROAD = `You turn a conversation into long-term memories about the two people in it, and write questions someone could ask months later.

Write one line per memory, 5 to 7 lines, in exactly this format:
turn number | memory | question | question | question

- memory: one self-contained third-person sentence stating a lasting or notable fact, naming the person. Keep it brief: do not repeat every detail of the turn.
- questions: three different questions answered by that turn (its exact words may hold details the memory leaves out). Name the person. Never mention "the conversation". Vary them across lines: direct facts, when or where, how or why, feelings, broad ones ("What hobbies does X have?"), and ones that need a small inference ("Would X enjoy ...?"). Prefer everyday wording that differs from the memory.
- Output only the lines.`;

// Half the worlds use this: people often search with a memory's own words, and want one specific detail
const DIRECT = `You turn a conversation into long-term memories about the two people in it, and write quiz questions about them.

Write one line per memory, 5 to 7 lines, in exactly this format:
turn number | memory | question | question | question

- memory: one self-contained third-person sentence stating a notable fact from that turn, naming the person. Summarise: leave out some of the turn's details.
- questions: three specific questions, each with one short answer found in that turn, such as "What did X buy for the trip?", "When did X start painting?", "How did X feel after the race?", "Why did X leave the job?", "What does X think about Y's plan?". At least one must ask about a detail that is in the turn but not in the memory. Name the person. Use the natural words for things. Never mention "the conversation".
- Output only the lines.`;

export function request(turns: Turn[], direct = false) {
  return {
    max_tokens: 900, temperature: 0.7,
    chat_template_kwargs: { enable_thinking: false },
    messages: [
      { role: 'system', content: direct ? DIRECT : BROAD },
      { role: 'user', content: turns.map((x, i) => `[${i + 1}] ${x.s}: ${x.t}`).join('\n') },
    ],
  };
}

export function parse(text: string, turns: Turn[]): Item[] {
  return text.split('\n').flatMap(line => {
    const [n, fact, ...qs] = line.split('|').map(s => s.trim()).filter(Boolean);
    const turn = Number(n?.replace(/\D/g, '')) - 1;
    const good = qs.filter(q => q.endsWith('?') && q.length < 200);
    return fact && turns[turn] && good.length ? [{ turn, fact, qs: good }] : [];
  });
}

const SMALL = new Set(('a an the is are was were be been do does did has have had of in on at to for from with and or what which who whom whose ' +
  'when where why how would could can should will').split(' '));

/** "What did Maya buy?" as an agent might put it about its own user: "What did the user buy?" or "What did they buy?" */
export function nameless(q: string, names: string[], they: boolean): string {
  const name = names.map(n => ({ n, at: q.search(new RegExp(`\\b${n}\\b`)) })).filter(x => x.at >= 0).sort((a, b) => a.at - b.at)[0]?.n;
  if (!name) return q;
  const plural: Record<string, string> = { does: 'do', is: 'are', was: 'were', has: 'have' };
  const out = they
    ? q.replace(new RegExp(`\\b(does|is|was|has) ${name}\\b(?!['’])`, 'gi'), (_, v: string) => {
        const p = plural[v.toLowerCase()]!;
        return `${v[0] === v[0]!.toUpperCase() ? p[0]!.toUpperCase() + p.slice(1) : p} they`;
      }).replace(new RegExp(`\\b${name}['’]s\\b`, 'g'), 'their').replace(new RegExp(`\\b${name}\\b`, 'g'), 'they')
    : q.replace(new RegExp(`\\b${name}\\b`, 'g'), 'the user');
  return out[0]!.toUpperCase() + out.slice(1);
}

/** The same question as bare search words. */
export function searchWords(q: string): string {
  const words = q.replace(/[?.,!]/g, '').split(/\s+/).filter(w => !SMALL.has(w.toLowerCase()));
  return words.length > 1 ? words.join(' ') : q;
}
