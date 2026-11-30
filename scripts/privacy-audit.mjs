#!/usr/bin/env node
// privacy-audit.mjs: Scans repository files and (when inside a git repo) every
// historical git blob for accidental secret, token, credential, or personal-path leaks.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

const RULES = [
  { name: 'api-key-sk', re: /\bsk-[A-Za-z0-9_-]{16,}\b/g },
  { name: 'github-pat', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  { name: 'bearer-secret', re: /Authorization:\s*Bearer\s+[A-Za-z0-9._~+/=-]{16,}/gi },
  { name: 'windows-numeric-user-path', re: /[A-Za-z]:\\Users\\[0-9]{4,}\b/g },
  { name: 'posix-numeric-user-path', re: /\/Users\/[0-9]{4,}\b|\/home\/[0-9]{4,}\b/g },
  { name: 'private-email', re: /[A-Za-z0-9._%+-]+@(?:gmail|qq|163|126|foxmail|outlook|hotmail)\.com\b/gi },
  { name: 'minted-quick-tunnel', re: /\b[a-z0-9]{2,}(?:-[a-z0-9]{2,}){2,}\.trycloudflare\.com\b/gi },
  {
    name: 'lan-private-ip',
    re: /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/g,
  },
  { name: 'query-launch-token', re: /[?&](?:token|t)=[A-Za-z0-9._~-]{20,}/g },
];

const EXTRA_TERMS = (process.env.PRIVACY_EXTRA_TERMS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

function scanContent(label, text, findings) {
  for (const r of RULES) {
    r.re.lastIndex = 0;
    const m = r.re.exec(text);
    if (m) findings.push(`${label}: matched [${r.name}] "${m[0].slice(0, 14)}…"`);
  }
  for (const term of EXTRA_TERMS) {
    if (text.toLowerCase().includes(term.toLowerCase())) {
      findings.push(`${label}: matched extra term (${term.length} chars)`);
    }
  }
}

function walkWorkingTree(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === '.git' || ent.name === 'node_modules') continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkWorkingTree(full, out);
    else out.push(full);
  }
  return out;
}

const findings = [];
const files = walkWorkingTree(root);
for (const f of files) {
  const rel = path.relative(root, f);
  const buf = fs.readFileSync(f);
  if (buf.includes(0)) continue;
  scanContent(`worktree:${rel}`, buf.toString('utf8'), findings);
}

let blobCount = 0;
if (fs.existsSync(path.join(root, '.git'))) {
  try {
    const revList = execFileSync('git', ['rev-list', '--objects', '--all'], {
      cwd: root,
      encoding: 'utf8',
    }).trim();
    const seen = new Set();
    for (const line of revList.split(/\r?\n/)) {
      if (!line) continue;
      const [sha, objPath = ''] = line.split(/\s+/, 2);
      if (seen.has(sha)) continue;
      seen.add(sha);
      const type = execFileSync('git', ['cat-file', '-t', sha], { cwd: root, encoding: 'utf8' }).trim();
      if (type !== 'blob') continue;
      const buf = execFileSync('git', ['cat-file', '-p', sha], { cwd: root, maxBuffer: 20 * 1024 * 1024 });
      if (buf.includes(0)) continue;
      blobCount++;
      scanContent(`git-blob:${sha.slice(0, 8)}(${objPath})`, buf.toString('utf8'), findings);
    }
  } catch {
    /* empty repo before first commit */
  }
}

if (findings.length) {
  console.error(`Privacy audit FAILED (${findings.length} finding(s)):`);
  for (const f of findings) console.error(`  - ${f}`);
  process.exit(1);
}

console.log(`Privacy audit PASSED: ${files.length} working-tree files, ${blobCount} git history blobs, 0 findings.`);
