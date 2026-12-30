// Memories are read by many agents and kept for a long time, so keys and passwords are stopped here whatever the agent was told.
// Aimed at certainty over reach: IDs, hashes and descriptions of where a secret is kept must pass.
import { UserError } from './types.js';

const REMOVED = '[secret removed]';

// Lengths are bounded so that no text, however odd, takes long to check
/** Formats that are nothing but keys. */
const KEYS = new RegExp([
  '-----BEGIN [A-Z ]*PRIVATE KEY-----[\\s\\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)',
  '\\b(?:sk|pk|rk)_(?:live|test)_\\w{10,}',                    // Stripe and lookalikes
  '\\bsk-(?=[\\w-]{0,80}\\d)(?=[\\w-]{0,80}[A-Z])[\\w-]{20,}',          // Anthropic, OpenAI, OpenRouter
  '\\bgh[pousr]_[A-Za-z0-9]{30,}', '\\bgithub_pat_\\w{30,}', '\\bglpat-[\\w-]{20,}',
  '\\bxox[abeoprs]-[\\w-]{10,}', '\\bxapp-[\\w-]{20,}',
  '\\b(?:AKIA|ASIA)[0-9A-Z]{16}\\b', '\\bAIza[\\w-]{35}',
  '\\bnpm_[A-Za-z0-9]{36}', '\\bhf_[A-Za-z0-9]{30,}', '\\bph[xs]_[A-Za-z0-9]{30,}', '\\bSG\\.[\\w-]{16,40}\\.[\\w-]{16,}',
  '\\b(?:mem|mat|mrt)_[0-9a-f]{48}\\b',                        // this server's own
  '\\beyJ[\\w-]{10,500}\\.eyJ[\\w-]{10,4000}\\.[\\w-]{10,}',         // JWT
].join('|'), 'g');

// The first group is kept, the second is the secret
const IN_URL = /(\b[a-z][a-z0-9+.-]{0,20}:\/\/[^\s:/@]{0,100}:)([^\s/@]{3,200})(?=@)/gi;
const BEARER = /(\bBearer\s+)([\w.~+/-]{20,}=*)/gi;
const LABELLED = /((?<![a-z0-9])(?:(pass(?:word|wd|phrase|code)|pwd)|(?:secret|token|api[ _-]?key|access[ _-]?key|secret[ _-]?key|private[ _-]?key))["'`]?\s*(?:\bis\b|\bwas\b|=>|[=:])\s*["'`]?)([^\s"'`,;]{6,})/gi;

/** `${VAR}`, `<password>`, `***`, `process.env.X`, `getSecret()`, `op://…`, `1Password`, `API_TOKEN_2`: where a secret goes or is, not the secret. */
const isPlaceholder = (s: string) =>
  /^[$<{[*%]|^(?:pass(?:word)?|pwd|secret|x{3,})$|^(?:process|import|os|env)\.|[()]|:\/\/|1password/i.test(s) || /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(s);
const isMixed = (s: string) => /\d/.test(s) && /[a-z]/i.test(s);
/** Random-looking, unlike `base64-encoded`. */
const isRandom = (s: string) => s.length >= 12 && isMixed(s) && ((/[a-z]/.test(s) && /[A-Z]/.test(s)) || (s.match(/\d/g)?.length ?? 0) >= 3);

export function redact(text: string): string {
  return text
    .replace(KEYS, REMOVED)
    .replace(IN_URL, (all, before, secret) => isPlaceholder(secret) ? all : before + REMOVED)
    .replace(BEARER, (all, before, secret) => isRandom(secret) ? before + REMOVED : all)
    .replace(LABELLED, (all, before, password, secret) =>
      !isPlaceholder(secret) && (password ? isMixed(secret) : isRandom(secret)) ? before + REMOVED : all);
}

/** For text the agent wrote: with the secret cut out it would mean nothing, so the agent has to say it differently. */
export function refuseSecrets(...texts: (string | undefined)[]): void {
  if (texts.some(t => t && redact(t) !== t)) {
    throw new UserError('Not stored: this contains what looks like a password or key, and other agents can read memories. ' +
      'Store where it is kept instead, for example "in 1Password, Payments vault", without the value');
  }
}
