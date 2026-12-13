#!/usr/bin/env node
// 章节质量自检：检查每章是否满足统一手把手骨架
// 用法：node scripts/check-chapters.mjs [--verbose]
import fs from 'node:fs';
import path from 'node:path';

const ROOT = 'src/content/learn';
const verbose = process.argv.includes('--verbose');

const CHECKS = [
  { key: '前置条件', test: (t) => /^## 前置条件/m.test(t) },
  { key: '第N步', test: (t) => /^### 第 \d+ 步/m.test(t) || /^## \d+、动手 A/m.test(t) },
  { key: '预期', test: (t) => /# 预期/.test(t) || /预期：/.test(t) },
  { key: '判据表', test: (t) => /判据表/.test(t) },
  { key: '五个坑', test: (t) => /五个坑|常见坑/.test(t) },
  { key: '发行版差异', test: (t) => /(yum|dnf).*(apt|apt-get)|(apt|apt-get).*(yum|dnf)/s.test(t) },
  { key: '练习', test: (t) => /练习/.test(t) },
  { key: '无Docker默认', test: (t) => !/^\s*1[.、]\s*安装 Docker/m.test(t) },
];

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p) : e.name.endsWith('.md') ? [p] : [];
  });
}

const files = walk(ROOT);
let perfect = 0;
const problems = [];
const perKey = Object.fromEntries(CHECKS.map((c) => [c.key, 0]));

for (const f of files) {
  const t = fs.readFileSync(f, 'utf8');
  const miss = CHECKS.filter((c) => !c.test(t)).map((c) => c.key);
  if (miss.length === 0) perfect++;
  else problems.push({ f, miss });
  for (const c of CHECKS) if (c.test(t)) perKey[c.key]++;
}

console.log(`章节总数 ${files.length}，全部达标 ${perfect}，有缺口 ${problems.length}\n`);
console.log('各检查项命中：');
for (const c of CHECKS) {
  const n = perKey[c.key];
  const bar = '█'.repeat(Math.round((n / files.length) * 30));
  console.log(`  ${c.key.padEnd(12)} ${String(n).padStart(3)}/${files.length} ${bar}`);
}

if (problems.length) {
  console.log('\n缺口明细（按缺项数排序）：');
  problems
    .sort((a, b) => b.miss.length - a.miss.length)
    .slice(0, verbose ? problems.length : 20)
    .forEach((p) => console.log(`  ${p.f.replace(ROOT + path.sep, '')}  缺：${p.miss.join('、')}`));
}

process.exit(problems.length === 0 ? 0 : 1);
