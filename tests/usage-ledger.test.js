// SPDX-License-Identifier: GPL-3.0-or-later
// @ts-check

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_MAX_TOKENS_PER_ENTRY,
  USAGE_LEDGER_FILE,
  appendUsageEntry,
  estimateTokens,
  readUsageEntries,
  resetUsageLedger,
  summarizeUsageLedger,
  usageLedgerPath
} from '../mcp/src/core/usage-ledger.js';

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'duplex-usage-'));
}

test('estimateTokens blends ASCII chars/4 and CJK chars/1.5, rounded up and capped', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens(null), 0);
  assert.equal(estimateTokens('abcd'), 1);
  assert.equal(estimateTokens('abcde'), 2);
  assert.equal(estimateTokens('你好'), 2, '2 CJK / 1.5 = 1.33 → ceil 2');
  assert.equal(estimateTokens('abc中文'), 3, '3/4 + 2/1.5 = 2.08 → ceil 3');
  assert.equal(estimateTokens('a'.repeat(400)), 100);
  assert.equal(estimateTokens('a'.repeat(1_000_000)), DEFAULT_MAX_TOKENS_PER_ENTRY);
  assert.equal(estimateTokens('a'.repeat(1_000_000), { maxTokensPerEntry: 50 }), 50);
  assert.equal(estimateTokens('中'.repeat(1000), { maxTokensPerEntry: 128 }), 128);
  assert.equal(estimateTokens('hello', { maxTokensPerEntry: -5 }), 2, 'invalid cap falls back to default');
});

test('appendUsageEntry writes append-only JSONL and tolerates corrupt lines', () => {
  const home = tempHome();
  try {
    assert.equal(usageLedgerPath({ homeDir: home }), path.join(home, USAGE_LEDGER_FILE));
    assert.equal(appendUsageEntry({ channel: 1, calls: 1, estInputTokens: 40 }, { homeDir: home }), true);
    assert.equal(appendUsageEntry({ channel: 2, artifacts: 1, creditsSpent: 4, base64AvoidedCount: 1 }, { homeDir: home }), true);
    assert.equal(appendUsageEntry({ channel: 9, calls: 1 }, { homeDir: home }), false, 'unknown channel rejected');
    assert.equal(appendUsageEntry(null, { homeDir: home }), false);

    const file = path.join(home, USAGE_LEDGER_FILE);
    const raw = fs.readFileSync(file, 'utf8');
    assert.equal(raw.trim().split(/\r?\n/).length, 2, 'append-only: one JSONL line per entry');
    // Inject corrupt + non-object + unknown-channel lines; reads must skip them silently.
    fs.appendFileSync(file, 'not-json\n[]\n{"channel":7,"ts":1}\n{"channel":1}\n');
    const entries = readUsageEntries({ homeDir: home });
    assert.equal(entries.length, 2);
    assert.equal(entries[0].channel, 1);
    assert.equal(typeof entries[0].ts, 'number');

    // A broken home path (a regular file) fails silently instead of throwing.
    const notADir = path.join(home, 'blocker');
    fs.writeFileSync(notADir, 'x');
    assert.equal(appendUsageEntry({ channel: 1, calls: 1 }, { homeDir: notADir }), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('summarizeUsageLedger aggregates three channels over today / last7Days / allTime', () => {
  const home = tempHome();
  try {
    const now = new Date(2026, 11, 14, 12, 0, 0, 0).getTime();
    const todayTs = now - 60_000;
    const threeDaysAgo = now - 3 * 86_400_000;
    const tenDaysAgo = now - 10 * 86_400_000;

    appendUsageEntry(
      { ts: todayTs, channel: 1, calls: 1, estInputTokens: 100, estOutputTokens: 50, estSavedTokens: 50 },
      { homeDir: home }
    );
    appendUsageEntry({ ts: todayTs, channel: 2, artifacts: 1, creditsSpent: 12.5, base64AvoidedCount: 1 }, { homeDir: home });
    appendUsageEntry({ ts: todayTs, channel: 3, calls: 1, bytesTransferred: 4000 }, { homeDir: home });
    appendUsageEntry(
      { ts: threeDaysAgo, channel: 1, calls: 2, estInputTokens: 80, estOutputTokens: 40 },
      { homeDir: home }
    );
    appendUsageEntry({ ts: threeDaysAgo, channel: 3, calls: 2, bytesTransferred: 800 }, { homeDir: home });
    appendUsageEntry(
      { ts: tenDaysAgo, channel: 1, calls: 1, estInputTokens: 20, estOutputTokens: 10, estSavedTokens: 10 },
      { homeDir: home }
    );
    appendUsageEntry({ ts: tenDaysAgo, channel: 2, artifacts: 2, creditsSpent: 30, base64AvoidedCount: 2 }, { homeDir: home });

    const summary = summarizeUsageLedger({ homeDir: home, now });
    assert.equal(summary.estimated, true);
    assert.match(summary.note, /estimate/i);
    assert.match(summary.note, /0 token tax/i);

    // Today: only todayTs entries.
    assert.deepEqual(summary.today.channel1, {
      calls: 1,
      estInputTokens: 100,
      estOutputTokens: 50,
      estSavedTokens: 50
    });
    assert.deepEqual(summary.today.channel2, { artifacts: 1, creditsSpent: 12.5, base64AvoidedCount: 1 });
    assert.deepEqual(summary.today.channel3, {
      calls: 1,
      bytesTransferred: 4000,
      estTrafficTokens: 1000,
      savingsNote: 'N/A (reverse channel)'
    });

    // Last 7 days: today + 3 days ago (10 days ago excluded).
    assert.deepEqual(summary.last7Days.channel1, {
      calls: 3,
      estInputTokens: 180,
      estOutputTokens: 90,
      estSavedTokens: 90
    });
    assert.deepEqual(summary.last7Days.channel2, { artifacts: 1, creditsSpent: 12.5, base64AvoidedCount: 1 });
    assert.equal(summary.last7Days.channel3.calls, 3);
    assert.equal(summary.last7Days.channel3.bytesTransferred, 4800);
    assert.equal(summary.last7Days.channel3.estTrafficTokens, 1200);
    assert.equal(summary.last7Days.channel3.savingsNote, 'N/A (reverse channel)');

    // All time: every valid entry.
    assert.equal(summary.allTime.channel1.calls, 4);
    assert.equal(summary.allTime.channel1.estInputTokens, 200);
    assert.equal(summary.allTime.channel1.estOutputTokens, 100);
    assert.equal(summary.allTime.channel1.estSavedTokens, 100);
    assert.deepEqual(summary.allTime.channel2, { artifacts: 3, creditsSpent: 42.5, base64AvoidedCount: 3 });
    assert.equal(summary.allTime.channel3.calls, 3);
    assert.equal(summary.allTime.channel3.bytesTransferred, 4800);
    assert.equal(summary.allTime.channel3.savingsNote, 'N/A (reverse channel)');

    // Empty ledger yields zeroed windows with the same shape.
    const empty = summarizeUsageLedger({ homeDir: path.join(home, 'missing'), now });
    assert.equal(empty.allTime.channel1.calls, 0);
    assert.equal(empty.today.channel2.artifacts, 0);
    assert.equal(empty.last7Days.channel3.savingsNote, 'N/A (reverse channel)');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('resetUsageLedger deletes the ledger and is idempotent', () => {
  const home = tempHome();
  try {
    appendUsageEntry({ channel: 1, calls: 1, estInputTokens: 10, estOutputTokens: 5 }, { homeDir: home });
    const file = path.join(home, USAGE_LEDGER_FILE);
    assert.equal(fs.existsSync(file), true);
    assert.equal(resetUsageLedger({ homeDir: home }), true);
    assert.equal(fs.existsSync(file), false);
    assert.equal(resetUsageLedger({ homeDir: home }), true, 'resetting an absent ledger is a no-op success');
    const summary = summarizeUsageLedger({ homeDir: home });
    assert.equal(summary.allTime.channel1.calls, 0);
    assert.equal(summary.today.channel1.estSavedTokens, 0);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
