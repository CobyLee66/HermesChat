#!/usr/bin/env node
/**
 * 本地发布产物清理：每个平台保留当前 package.json 版本 + 最近两个旧版本。
 * 只识别明确的版本化文件/目录，未版本化构建产物与元数据不参与删除。
 *
 * 用法：node scripts/prune-release-artifacts.js [--dry-run]
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const DRY_RUN = process.argv.includes('--dry-run');
const CURRENT_VERSION = require(path.join(ROOT, 'package.json')).version;

const RULES = [
  {
    platform: 'Android',
    directory: 'dist',
    patterns: [
      /^HermesChat-(\d+\.\d+\.\d+)\.apk$/i,
      /^HermesMobile-v?(\d+\.\d+\.\d+)(?:-release)?\.apk$/i,
      /^release-(\d+\.\d+\.\d+)$/,
    ],
  },
  {
    platform: 'macOS',
    directory: 'dist-desktop',
    patterns: [
      /^HermesChat-(\d+\.\d+\.\d+)(?:-[a-z0-9_]+)?\.dmg(?:\.blockmap)?$/i,
      /^dmg-build-(\d+\.\d+\.\d+)\.log$/i,
    ],
  },
  {
    platform: 'Windows',
    directory: 'dist-desktop',
    patterns: [/^HermesChat[ -]Setup[ -](\d+\.\d+\.\d+)\.exe(?:\.blockmap)?$/i],
  },
];

function compareVersions(a, b) {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) {
      return left[i] - right[i];
    }
  }
  return 0;
}

function versionOf(name, patterns) {
  for (const pattern of patterns) {
    const match = name.match(pattern);
    if (match) {
      return match[1];
    }
  }
  return null;
}

function pruneRule(rule) {
  const directory = path.join(ROOT, rule.directory);
  if (!fs.existsSync(directory)) {
    return {kept: [], deleted: []};
  }
  const artifacts = fs
    .readdirSync(directory, {withFileTypes: true})
    .map(entry => ({
      name: entry.name,
      version: versionOf(entry.name, rule.patterns),
    }))
    .filter(entry => entry.version);
  const older = [...new Set(artifacts.map(entry => entry.version))]
    .filter(version => version !== CURRENT_VERSION)
    .sort((a, b) => compareVersions(b, a));
  const kept = [CURRENT_VERSION, ...older.slice(0, 2)];
  const keep = new Set(kept);
  const deleted = [];
  for (const artifact of artifacts) {
    if (keep.has(artifact.version)) {
      continue;
    }
    const target = path.join(directory, artifact.name);
    deleted.push(path.join(rule.directory, artifact.name));
    if (!DRY_RUN) {
      fs.rmSync(target, {recursive: true, force: true});
    }
  }
  return {kept, deleted};
}

let deleteCount = 0;
for (const rule of RULES) {
  const {kept, deleted} = pruneRule(rule);
  console.log(`[${rule.platform}] 保留版本：${kept.join(', ')}`);
  for (const target of deleted) {
    console.log(`${DRY_RUN ? '[预览删除]' : '[已删除]'} ${target}`);
  }
  deleteCount += deleted.length;
}
console.log(
  `${DRY_RUN ? '预览' : '清理'}完成：${deleteCount} 个超龄文件/目录${
    DRY_RUN ? '（未执行删除）' : ''
  }`,
);
