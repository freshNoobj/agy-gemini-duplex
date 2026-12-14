// SPDX-License-Identifier: GPL-3.0-or-later
// @ts-check

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

/** @type {string[]} */
const errors = [];

const manifestPath = path.join(repoRoot, '.antigravity-plugin/plugin.json');
if (!fs.existsSync(manifestPath)) {
  errors.push('Missing .antigravity-plugin/plugin.json');
} else {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  for (const field of ['name', 'displayName', 'version', 'description', 'logo']) {
    if (!manifest[field] || typeof manifest[field] !== 'string') {
      errors.push(`plugin.json missing required string field: ${field}`);
    }
  }
  if (manifest.name && !/^[a-z0-9-]+$/.test(manifest.name)) {
    errors.push(`plugin.json name must be kebab-case: ${manifest.name}`);
  }
  if (manifest.logo) {
    const logoAbs = path.join(repoRoot, manifest.logo);
    if (!fs.existsSync(logoAbs)) {
      errors.push(`plugin.json logo path does not exist: ${manifest.logo}`);
    }
  }
}

// Ensure no conflicting root plugin.json or root AGENTS.md that triggers agy --strict warnings
for (const shadowed of ['plugin.json', 'AGENTS.md', '.mcp.json', 'mcp.json']) {
  if (fs.existsSync(path.join(repoRoot, shadowed))) {
    errors.push(`Root file '${shadowed}' triggers Antigravity --strict warnings; remove it.`);
  }
}

const mcpConfigPath = path.join(repoRoot, 'mcp_config.json');
if (!fs.existsSync(mcpConfigPath)) {
  errors.push('Missing mcp_config.json');
} else {
  const cfg = JSON.parse(fs.readFileSync(mcpConfigPath, 'utf8'));
  if (!cfg.mcpServers || typeof cfg.mcpServers !== 'object' || Object.keys(cfg.mcpServers).length === 0) {
    errors.push('mcp_config.json must define at least one server in mcpServers');
  } else {
    for (const [serverName, def] of Object.entries(cfg.mcpServers)) {
      if (!def.command || !Array.isArray(def.args)) {
        errors.push(`mcp_config.json server '${serverName}' must define command and args[]`);
      } else if (def.args[0] && def.args[0].startsWith('./')) {
        const entryAbs = path.join(repoRoot, def.args[0]);
        if (!fs.existsSync(entryAbs)) {
          errors.push(`mcp_config.json entry script not found: ${def.args[0]}`);
        }
      }
    }
  }
}

if (!fs.existsSync(path.join(repoRoot, 'rules/AGENTS.md'))) {
  errors.push('Missing rules/AGENTS.md');
}

const skillsDir = path.join(repoRoot, 'skills');
if (!fs.existsSync(skillsDir)) {
  errors.push('Missing skills/ directory');
} else {
  const skillDirs = fs
    .readdirSync(skillsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory());
  if (skillDirs.length === 0) {
    errors.push('skills/ directory contains no skills');
  }
  for (const dir of skillDirs) {
    const skillMd = path.join(skillsDir, dir.name, 'SKILL.md');
    if (!fs.existsSync(skillMd)) {
      errors.push(`Missing SKILL.md inside skills/${dir.name}`);
      continue;
    }
    const content = fs.readFileSync(skillMd, 'utf8');
    const fm = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!fm) {
      errors.push(`skills/${dir.name}/SKILL.md missing YAML frontmatter`);
      continue;
    }
    if (!/^name:\s*\S+/m.test(fm[1]) || !/^description:\s*\S+/m.test(fm[1])) {
      errors.push(`skills/${dir.name}/SKILL.md frontmatter must include name and description`);
    }
  }
}

if (errors.length > 0) {
  console.error('Plugin validation FAILED:');
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}

console.log('Plugin validation PASSED: manifest, mcp_config, rules, logo, and all skills verified.');
