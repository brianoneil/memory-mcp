import { describe, expect, test } from 'vitest';
import { redact } from '../src/secrets.js';

// Assembled here so that no scanner takes this file for a leak
const long = 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
const secret = [
  'pk_test_FAKE_9fQ2xLm7Tz41', `sk-ant-api03-${long}`, `sk-proj-${long}`, `ghp_${long}`, `github_pat_${long}`, `xoxb-1234567890-${long}`,
  'AKIA' + 'IOSFODNN7EXAMPLE', 'AIza' + long.slice(0, 35), `npm_${long}`, `mem_${'0a1b2c3d'.repeat(6)}`,
  `eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.${long}`, '-----BEGIN RSA PRIVATE KEY-----\nMIIEow\nabc\n-----END RSA PRIVATE KEY-----',
];

describe('secrets', () => {
  test.each(secret)('%s is removed wherever it stands', value => {
    expect(redact(`Brian: use ${value} for the call`)).toBe('Brian: use [secret removed] for the call');
  });

  test.each([
    ['the password is hunter2', 'the password is [secret removed]'],
    ['DB_PASSWORD="tr0ub4dor&3"', 'DB_PASSWORD="[secret removed]"'],
    ['{"api_key":"9fQ2xLm7Tz41"}', '{"api_key":"[secret removed]"}'],
    ['client secret: 8f14e45fceea167a', 'client secret: [secret removed]'],
    ['postgres://app:s3cr3tpw@db.example/main', 'postgres://app:[secret removed]@db.example/main'],
    [`curl -H "Authorization: Bearer ${long}"`, 'curl -H "Authorization: Bearer [secret removed]"'],
  ])('%s', (text, clean) => expect(redact(text)).toBe(clean));

  test.each([
    'The Paylane key is in 1Password, in the Payments vault, under "paylane live"',
    'The staging password is in 1Password-Payments2', 'The API key is in ~/.config/app/key2.json',
    'The token is base64-encoded and lasts 15 minutes', 'Tokens: access 1 hour, refresh 30 days', 'The token is rotated every 90days',
    'password: ${DB_PASSWORD_2}', 'api_key = process.env.PAYLANE_KEY2', 'token: PAYLANE_TOKEN_V2', 'secret = getSecret("paylane2")', 'postgres://user:password@localhost/db',
    'Password hashing uses bcrypt12, not md5', 'The password must have 12 characters', 'Fixed in 185caad7f3b1c9d2e4f5a6b7c8d9e0f1a2b3c4d5',
    'Memory 01MB49BY07TMQW6D93ME9F19KT, session memory-mcp:k3f9ab', 'https://github.com/acme/api/issues/42', 'http://localhost:8080/@me',
    'database_id 3b1c9d2e-4f5a-6b7c-8d9e-0f1a2b3c4d5e', 'Use sk-learn style names such as sk-some-long-hyphenated-name',
  ])('passes: %s', text => expect(redact(text)).toBe(text));

  test('no text takes long to check', () => {
    const started = performance.now();
    for (const part of ['token key password ', 'a-', 'x_', 'sk-', 'sk-a', 'eyJ', 'eyJaaaaaaaaaaaa.', 'a://', 'http://a:', 'SG.', '-----BEGIN PRIVATE KEY-----', 'password=', 'Bearer ']) {
      redact(part.repeat(20_000 / part.length));
    }
    expect(performance.now() - started).toBeLessThan(500);
  });
});
