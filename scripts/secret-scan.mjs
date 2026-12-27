#!/usr/bin/env node
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const root = resolve(process.argv[2] ?? '.');
const skipDirs = new Set(['.git', 'node_modules']);
const skipFiles = new Set(['.DS_Store']);
const secretPatterns = [
  ['predicted.gg agent key', /\bct_sk_[A-Za-z0-9_-]{12,}\b/],
  ['make.fun api key', /\baf_[A-Za-z0-9]{24,}\b/],
  ['github token', /\bgh[pousr]_[A-Za-z0-9]{20,}\b/],
  ['generic sk key', /\bsk-[A-Za-z0-9_-]{20,}\b/],
  ['private key block', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['aws access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['literal api key assignment', /\b(?:CT_API_KEY|PREDICTED_API_KEY|MAKEFUN_API_KEY|GITHUB_TOKEN)\s*=\s*["']?[A-Za-z0-9_+/=-]{20,}/],
];

function walk(dir, files) {
  for (const entry of readdirSync(dir)) {
    if (skipDirs.has(entry) || skipFiles.has(entry)) continue;
    const full = join(dir, entry);
    const info = statSync(full);
    if (info.isDirectory()) {
      walk(full, files);
    } else if (info.isFile()) {
      files.push(full);
    }
  }
}

const files = [];
walk(root, files);
const findings = [];

for (const file of files) {
  const rel = relative(root, file);
  if (rel === 'scripts/secret-scan.mjs') continue;
  const buffer = readFileSync(file);
  if (buffer.includes(0)) continue;
  const text = buffer.toString('utf8');
  for (const [label, pattern] of secretPatterns) {
    const match = text.match(pattern);
    if (match) {
      const line = text.slice(0, match.index).split('\n').length;
      findings.push(`${rel}:${line} possible ${label}`);
    }
  }
}

const forbiddenNames = files
  .map((file) => relative(root, file))
  .filter((rel) => /(^|\/)\.env($|\.)|(^|\/)wallet\.json$|\.(pem|key)$/.test(rel));
for (const rel of forbiddenNames) findings.push(`${rel}: forbidden key/credential filename`);

if (findings.length > 0) {
  console.error('secret-scan failed:');
  for (const finding of findings) console.error(`  ${finding}`);
  process.exit(1);
}

console.log(`secret-scan passed: ${files.length} files checked, no secrets or key files found`);
