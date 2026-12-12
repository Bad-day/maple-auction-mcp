/**
 * Claude 데스크톱 확장(.mcpb) 빌드
 * 서버를 단일 파일로 번들링하고 fixtures(데모 데이터)와 함께 패키징한다.
 * 출력: release/maple-auction-mcp-<version>.mcpb
 */
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
const out = path.join(root, 'build', 'mcpb');
const run = (cmd) => execSync(cmd, { cwd: root, stdio: 'inherit' });

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(path.join(out, 'server'), { recursive: true });

run(
  `npx -y esbuild@0.28.2 packages/mcp-server/src/index.ts --bundle --platform=node --format=esm --target=node18 ` +
    `--outfile=${JSON.stringify(path.join(out, 'server', 'index.mjs'))} --external:bufferutil --external:utf-8-validate ` +
    `--banner:js="import { createRequire as __cr } from 'module'; const require = __cr(import.meta.url);" --log-level=warning`
);
fs.cpSync(path.join(root, 'packages', 'mcp-server', 'fixtures'), path.join(out, 'fixtures'), { recursive: true });

const manifest = JSON.parse(fs.readFileSync(path.join(root, 'mcpb', 'manifest.json'), 'utf8'));
manifest.version = version;
fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify(manifest, null, 2));
fs.writeFileSync(
  path.join(out, 'package.json'),
  JSON.stringify({ name: 'maple-auction-mcp', version, type: 'module', private: true }, null, 2)
);

fs.mkdirSync(path.join(root, 'release'), { recursive: true });
const file = path.join(root, 'release', `maple-auction-mcp-${version}.mcpb`);
run(`npx -y @anthropic-ai/mcpb@2.1.2 validate ${JSON.stringify(path.join(out, 'manifest.json'))}`);
run(`npx -y @anthropic-ai/mcpb@2.1.2 pack ${JSON.stringify(out)} ${JSON.stringify(file)}`);
console.log(`\n→ ${file}`);
