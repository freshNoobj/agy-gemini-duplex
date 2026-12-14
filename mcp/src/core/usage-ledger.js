// SPDX-License-Identifier: GPL-3.0-or-later
// Modified 2026-12-14 for agy-gemini-duplex: local append-only usage ledger for the three channels
// (0 token tax: never injected into any MCP/LLM response, never sent off the machine).
// @ts-check

import fs from 'node:fs';
import path from 'node:path';
import { resolveDuplexHome } from './config.js';

export const USAGE_LEDGER_FILE = 'usage-ledger.jsonl';
export const DEFAULT_MAX_TOKENS_PER_ENTRY = 128_000;
export const CHANNEL3_SAVINGS_NOTE = 'N/A (reverse channel)';
export const USAGE_LEDGER_NOTE =
  'Local heuristic estimate only: ASCII chars/4 + CJK chars/1.5, rounded up and capped per entry. Never injected into any MCP/LLM response (0 token tax). Channel 3 is a reverse channel: savings N/A.';

/** CJK ideographs, kana, full-width forms and CJK punctuation (1.5 chars ≈ 1 token). */
const CJK_RE = /[\u2E80-\u303F\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/g;
const DAY_MS = 86_400_000;

/** @param {{ homeDir?: string }} [options] @returns {string} */
function resolveHomeDir(options = {}) {
  const explicit = typeof options?.homeDir === 'string' ? options.homeDir.trim() : '';
  if (explicit) return path.resolve(explicit);
  return resolveDuplexHome(process.env);
}

/** Absolute path of the append-only JSONL ledger (`$DUPLEX_HOME/usage-ledger.jsonl`). */
export function usageLedgerPath(options = {}) {
  return path.join(resolveHomeDir(options), USAGE_LEDGER_FILE);
}

/**
 * Pure in-memory token estimate: ASCII chars / 4 + CJK chars / 1.5, rounded up,
 * capped per call so a huge file cannot inflate the ledger.
 * @param {unknown} text
 * @param {{ maxTokensPerEntry?: number }} [options]
 * @returns {number}
 */
export function estimateTokens(text, options = {}) {
  if (typeof text !== 'string' || text.length === 0) return 0;
  const rawCap = Number(options?.maxTokensPerEntry);
  const cap = Number.isFinite(rawCap) && rawCap > 0 ? Math.floor(rawCap) : DEFAULT_MAX_TOKENS_PER_ENTRY;
  const cjkCount = (text.match(CJK_RE) || []).length;
  const asciiCount = Math.max(0, text.length - cjkCount);
  return Math.min(Math.ceil(asciiCount / 4 + cjkCount / 1.5), cap);
}

/**
 * Append one usage record as a single JSONL line. Failures are swallowed so the
 * ledger can never block or break the main request path.
 * @param {Record<string, any>} entry
 * @param {{ homeDir?: string }} [options]
 * @returns {boolean}
 */
export function appendUsageEntry(entry, options = {}) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const channel = Number(entry.channel);
  if (channel !== 1 && channel !== 2 && channel !== 3) return false;
  const rawTs = Number(entry.ts);
  const ts = Number.isFinite(rawTs) && rawTs > 0 ? rawTs : Date.now();
  try {
    const file = usageLedgerPath(options);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify({ ...entry, channel, ts })}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

/** Read all valid entries, skipping blank, corrupt or unknown-channel lines. */
export function readUsageEntries(options = {}) {
  let raw = '';
  try {
    raw = fs.readFileSync(usageLedgerPath(options), 'utf8');
  } catch {
    return [];
  }
  /** @type {Array<Record<string, any>>} */
  const entries = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const channel = Number(parsed.channel);
      const ts = Number(parsed.ts);
      if ((channel !== 1 && channel !== 2 && channel !== 3) || !Number.isFinite(ts)) continue;
      entries.push({ ...parsed, channel, ts });
    } catch {
      /* tolerate a partially written / corrupted line */
    }
  }
  return entries;
}

/** @param {unknown} value @returns {number} */
function count(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function emptyWindow() {
  return {
    channel1: { calls: 0, estInputTokens: 0, estOutputTokens: 0, estSavedTokens: 0 },
    channel2: { artifacts: 0, creditsSpent: 0, base64AvoidedCount: 0 },
    channel3: { calls: 0, bytesTransferred: 0, estTrafficTokens: 0, savingsNote: CHANNEL3_SAVINGS_NOTE }
  };
}

function accumulate(window, entry) {
  if (entry.channel === 1) {
    const out = count(entry.estOutputTokens);
    window.channel1.calls += Math.max(1, Math.floor(count(entry.calls) || 1));
    window.channel1.estInputTokens += count(entry.estInputTokens);
    window.channel1.estOutputTokens += out;
    window.channel1.estSavedTokens += entry.estSavedTokens === undefined ? out : count(entry.estSavedTokens);
    return;
  }
  if (entry.channel === 2) {
    window.channel2.artifacts += count(entry.artifacts);
    window.channel2.creditsSpent += count(entry.creditsSpent);
    window.channel2.base64AvoidedCount += count(entry.base64AvoidedCount);
    return;
  }
  const bytes = count(entry.bytesTransferred);
  window.channel3.calls += Math.max(1, Math.floor(count(entry.calls) || 1));
  window.channel3.bytesTransferred += bytes;
  window.channel3.estTrafficTokens +=
    entry.estTrafficTokens === undefined ? Math.ceil(bytes / 4) : count(entry.estTrafficTokens);
}

/**
 * Aggregate the three channels over today / last 7 days / all time.
 * All figures are explicit local estimates (`estimated: true`).
 * @param {{ homeDir?: string, now?: number }} [options]
 * @returns {Record<string, any>}
 */
export function summarizeUsageLedger(options = {}) {
  const rawNow = Number(options?.now);
  const now = Number.isFinite(rawNow) && rawNow > 0 ? rawNow : Date.now();
  const dayStart = new Date(now);
  dayStart.setHours(0, 0, 0, 0);
  const todayStart = dayStart.getTime();
  const todayEnd = todayStart + DAY_MS;
  const sevenDayStart = now - 7 * DAY_MS;

  const today = emptyWindow();
  const last7Days = emptyWindow();
  const allTime = emptyWindow();
  for (const entry of readUsageEntries(options)) {
    accumulate(allTime, entry);
    if (entry.ts >= sevenDayStart && entry.ts <= now) accumulate(last7Days, entry);
    if (entry.ts >= todayStart && entry.ts < todayEnd) accumulate(today, entry);
  }
  for (const window of [today, last7Days, allTime]) {
    window.channel2.creditsSpent = Math.round(window.channel2.creditsSpent * 1000) / 1000;
  }
  return {
    estimated: true,
    note: USAGE_LEDGER_NOTE,
    generatedAt: new Date(now).toISOString(),
    today,
    last7Days,
    allTime
  };
}

/** Clear the local ledger by deleting the JSONL file (no-op when absent). */
export function resetUsageLedger(options = {}) {
  try {
    fs.rmSync(usageLedgerPath(options), { force: true });
    return true;
  } catch {
    return false;
  }
}
