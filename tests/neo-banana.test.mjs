import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createNeoBananaTracker, parseDurationMs } from '../scripts/neo-banana.mjs';
import { readUnifiedConfig, setUnifiedConfig } from '../scripts/runtime-paths.mjs';
import { formatNeoBananaAge, formatNeoBananaCountdown, neoBananaPresentation, resolveEffectiveNeoBananaStatus } from '../sidecars/gemini_chan/neo-banana-format.mjs';

function makeBrainDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'gemini-chan-nb-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeTranscript(brainDir, convId, steps, mtimeMs, filename = 'transcript.jsonl') {
  const logsDir = join(brainDir, convId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  const filePath = join(logsDir, filename);
  writeFileSync(filePath, steps.map(s => JSON.stringify(s)).join('\n') + '\n', 'utf8');
  const dt = new Date(mtimeMs);
  utimesSync(filePath, dt, dt);
  return filePath;
}

test('parseDurationMs parses Go-style and fractional-second countdowns and rejects invalid values', () => {
  assert.equal(parseDurationMs('4h44m39s'), (4 * 3600 + 44 * 60 + 39) * 1000);
  assert.equal(parseDurationMs('3h11m56s'), (3 * 3600 + 11 * 60 + 56) * 1000);
  assert.equal(parseDurationMs('15m'), 15 * 60 * 1000);
  assert.equal(parseDurationMs('45s'), 45 * 1000);
  assert.equal(parseDurationMs('45.2s'), 45_200);
  assert.equal(parseDurationMs('1m2.5s'), 62_500);
  assert.equal(parseDurationMs('0.001s'), 1);
  assert.equal(parseDurationMs('0s'), null);
  assert.equal(parseDurationMs(''), null);
  assert.equal(parseDurationMs('tomorrow'), null);
});

test('detects image-bucket 429 quota reached and expires back to ready after resetAt', t => {
  const brainDir = makeBrainDir(t);
  const eventAt = Date.parse('2026-12-20T04:24:42.000Z');
  writeTranscript(brainDir, '56ecf4df-test', [
    {
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-20T04:24:39.000Z',
      tool_calls: [{ name: 'generate_image' }]
    },
    {
      type: 'GENERIC',
      status: 'ERROR',
      created_at: '2026-12-20T04:24:42.000Z',
      content: 'Encountered error in step execution: image generation quota exceeded, try again later: transport error (ResourceExhausted, HTTP 429): You have exhausted your capacity on this model. Your quota will reset after 4h44m39s.: RESOURCE_EXHAUSTED (code 429): You have exhausted your capacity on this model. Your quota will reset after 4h44m39s.'
    }
  ], eventAt);

  let now = eventAt + 60_000;
  const tracker = createNeoBananaTracker({ directory: brainDir, clock: () => now, scanThrottleMs: 0 });
  const active = tracker.readCurrent(now);
  assert.equal(active.state, 'quota_reached');
  assert.equal(active.quotaScope, 'image_bucket');
  assert.equal(active.httpStatus, 429);
  assert.equal(active.errorCode, 'RESOURCE_EXHAUSTED');
  assert.equal(active.recentCalls5h, 1);
  assert.equal(active.resetAt, new Date(eventAt + parseDurationMs('4h44m39s')).toISOString());

  now = Date.parse(active.resetAt) + 1_000;
  const expired = tracker.readCurrent(now);
  assert.equal(expired.state, 'ready');
  assert.equal(expired.resetAt, undefined);
  assert.equal(expired.detail, 'Neon Banana ready · 1 in 5h');
});

test('detects fractional-second 429 and countdown-less 429 fallback expiring after errorTtlMs', t => {
  const brainDir = makeBrainDir(t);
  const t0 = Date.parse('2026-12-20T05:00:00.000Z');
  writeTranscript(brainDir, 'conv-frac-429', [
    {
      type: 'GENERIC',
      status: 'ERROR',
      created_at: new Date(t0).toISOString(),
      content: 'Encountered error in step execution: image generation quota exceeded, try again later: RESOURCE_EXHAUSTED (code 429): Your quota will reset after 45.2s.'
    }
  ], t0);

  const tracker = createNeoBananaTracker({ directory: brainDir, scanThrottleMs: 0, errorTtlMs: 10 * 60_000 });
  const frac = tracker.readCurrent(t0 + 10_000);
  assert.equal(frac.state, 'quota_reached');
  assert.equal(frac.resetAt, new Date(t0 + 45_200).toISOString());
  assert.equal(tracker.readCurrent(t0 + 46_000).state, 'ready');

  const t1 = t0 + 20 * 60_000;
  writeTranscript(brainDir, 'conv-nocountdown-429', [
    {
      type: 'GENERIC',
      status: 'ERROR',
      created_at: new Date(t1).toISOString(),
      content: 'Encountered error in step execution: image generation quota exceeded, try again later: RESOURCE_EXHAUSTED (code 429): Rate limit reached.'
    }
  ], t1);
  const noCountdown = tracker.readCurrent(t1 + 60_000);
  assert.equal(noCountdown.state, 'quota_reached');
  assert.equal(noCountdown.resetAt, undefined);
  assert.equal(noCountdown.quotaScope, 'image_bucket');

  // Formatter keeps countdown-less quota_reached active (does not collapse to ready immediately).
  const effective = resolveEffectiveNeoBananaStatus(noCountdown, t1 + 60_000);
  assert.equal(effective.state, 'quota_reached');
  const presentation = neoBananaPresentation(noCountdown, t1 + 60_000, 'en');
  assert.equal(presentation.badgeLabel, 'Quota reached');
  assert.equal(presentation.metaText, '');

  // Expires after errorTtlMs in tracker.
  assert.equal(tracker.readCurrent(t1 + 11 * 60_000).state, 'ready');

  // Also test countdown-less baseline 429.
  const t2 = t1 + 20 * 60_000;
  writeTranscript(brainDir, 'conv-base-nocountdown', [
    {
      type: 'GENERIC',
      source: 'SYSTEM',
      created_at: new Date(t2).toISOString(),
      content: '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-20T05:40:00Z sender=system content=The subagent Helper (image-generator) encountered an error: RESOURCE_EXHAUSTED (code 429): Individual quota reached.\n</SYSTEM_MESSAGE>'
    }
  ], t2);
  const baseNoCd = tracker.readCurrent(t2 + 30_000);
  assert.equal(baseNoCd.state, 'quota_reached');
  assert.equal(baseNoCd.quotaScope, 'baseline');
  assert.equal(baseNoCd.resetAt, undefined);
  assert.notEqual(baseNoCd.etag, noCountdown.etag);
  assert.equal(tracker.readCurrent(t2 + 11 * 60_000).state, 'ready');
});

test('detects baseline 429 on image-generator subagent system message', t => {
  const brainDir = makeBrainDir(t);
  const eventAt = Date.parse('2026-12-19T19:39:26.000Z');
  writeTranscript(brainDir, 'e013545f-test', [
    {
      type: 'GENERIC',
      source: 'SYSTEM',
      created_at: '2026-12-19T19:39:26.000Z',
      content: '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-19T19:39:26Z sender=system priority=MESSAGE_PRIORITY_HIGH content=The subagent Helium Low Icon Generator (image-generator) with id "cd0c78fb" encountered an error and has either stopped or failed to start execution: RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h11m56s.\n</SYSTEM_MESSAGE>'
    }
  ], eventAt);

  const tracker = createNeoBananaTracker({ directory: brainDir, scanThrottleMs: 0 });
  const status = tracker.readCurrent(eventAt + 10_000);
  assert.equal(status.state, 'quota_reached');
  assert.equal(status.quotaScope, 'baseline');
  assert.equal(status.httpStatus, 429);
  assert.equal(status.recentCalls5h, 0);
  assert.equal(status.resetAt, new Date(eventAt + parseDurationMs('3h11m56s')).toISOString());
});

test('ignores read_file tool output containing baseline 429 fixture and anchors real system message to [Message] timestamp', t => {
  const brainDir = makeBrainDir(t);
  const base = Date.parse('2026-12-25T19:20:00.000Z');
  writeTranscript(brainDir, 'conv-readfile-fixture', [
    {
      type: 'GENERIC',
      source: 'MODEL',
      status: 'DONE',
      created_at: new Date(base).toISOString(),
      content: 'Showing lines 1-20 of 20\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-19T19:39:26Z sender=system priority=MESSAGE_PRIORITY_HIGH content=The subagent Helper (image-generator) with id "cd0c78fb" encountered an error and has either stopped or failed to start execution: RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 3h11m56s.\n</SYSTEM_MESSAGE>'
    }
  ], base);

  const tracker = createNeoBananaTracker({ directory: brainDir, scanThrottleMs: 0 });
  assert.equal(tracker.readCurrent(base + 10_000).state, 'ready');

  const msgAt = Date.parse('2026-12-25T19:10:00.000Z');
  const stepAt = Date.parse('2026-12-25T19:25:00.000Z');
  writeTranscript(brainDir, 'conv-real-older-ts', [
    {
      type: 'SYSTEM_MESSAGE',
      source: 'SYSTEM',
      status: 'DONE',
      created_at: new Date(stepAt).toISOString(),
      content: '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-25T19:10:00Z sender=system priority=MESSAGE_PRIORITY_HIGH content=The subagent Helper (image-generator) with id "abc123" encountered an error and has either stopped or failed to start execution: RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 30m.\n</SYSTEM_MESSAGE>'
    }
  ], stepAt);

  const realStatus = tracker.readCurrent(stepAt + 5_000);
  assert.equal(realStatus.state, 'quota_reached');
  assert.equal(realStatus.lastEventAt, new Date(msgAt).toISOString());
  assert.equal(realStatus.resetAt, new Date(msgAt + 30 * 60_000).toISOString());
});

test('detects 503 server busy, 500/504 errors, and safety blocks with TTL expiry', t => {
  const brainDir = makeBrainDir(t);
  const t0 = Date.parse('2026-12-21T06:41:46.000Z');
  writeTranscript(brainDir, 'conv-503', [
    {
      type: 'GENERIC',
      status: 'ERROR',
      created_at: '2026-12-21T06:41:46.000Z',
      content: 'Encountered error in step execution: image failed to generate: transport error (Unavailable, HTTP 503): No capacity available for model gemini-nano-banana-3 on the server: UNAVAILABLE (code 503)'
    }
  ], t0);

  const tracker = createNeoBananaTracker({ directory: brainDir, scanThrottleMs: 0 });
  const busy = tracker.readCurrent(t0 + 2 * 60_000);
  assert.equal(busy.state, 'server_busy');
  assert.equal(busy.model, 'gemini-nano-banana-3');
  assert.equal(busy.httpStatus, 503);
  assert.equal(tracker.readCurrent(t0 + 16 * 60_000).state, 'ready');

  const t1 = t0 + 20 * 60_000;
  writeTranscript(brainDir, 'conv-500', [
    {
      type: 'GENERIC',
      status: 'ERROR',
      created_at: new Date(t1).toISOString(),
      content: 'Encountered error in step execution: image failed to generate: transport error (Internal, HTTP 500): INTERNAL'
    }
  ], t1);
  const err = tracker.readCurrent(t1 + 60_000);
  assert.equal(err.state, 'error');
  assert.equal(err.httpStatus, 500);
  assert.equal(tracker.readCurrent(t1 + 11 * 60_000).state, 'ready');

  const t2 = t1 + 15 * 60_000;
  writeTranscript(brainDir, 'conv-block', [
    {
      type: 'GENERIC',
      tool_name: 'generate_image',
      status: 'ERROR',
      created_at: new Date(t2).toISOString(),
      content: 'Encountered error in step execution: image failed to generate: IMAGE_SAFETY'
    }
  ], t2);
  const blocked = tracker.readCurrent(t2 + 30_000);
  assert.equal(blocked.state, 'blocked');
  assert.equal(blocked.errorCode, 'IMAGE_SAFETY');
  assert.equal(tracker.readCurrent(t2 + 11 * 60_000).state, 'ready');
});

test('FIFO calls queue aligns parallel tool_calls batches and ignores unrelated tool errors', t => {
  const brainDir = makeBrainDir(t);
  const base = Date.parse('2026-12-22T02:00:00.000Z');
  const sameSecond = new Date(base).toISOString();

  // [read_file, generate_image] with identical 1s created_at — 503 on generate_image must not be swallowed.
  writeTranscript(brainDir, 'conv-parallel-503', [
    {
      type: 'PLANNER_RESPONSE',
      created_at: sameSecond,
      tool_calls: [{ name: 'read_file' }, { name: 'generate_image' }]
    },
    {
      type: 'GENERIC',
      status: 'DONE',
      created_at: sameSecond,
      content: 'file contents'
    },
    {
      type: 'GENERIC',
      status: 'ERROR',
      created_at: sameSecond,
      content: 'Encountered error in step execution: image failed to generate: transport error (Unavailable, HTTP 503): No capacity available for model gemini-nano-banana-3 on the server'
    }
  ], base);
  const tracker1 = createNeoBananaTracker({ directory: brainDir, scanThrottleMs: 0 });
  const busy = tracker1.readCurrent(base + 10_000);
  assert.equal(busy.state, 'server_busy');
  assert.equal(busy.recentCalls5h, 1);

  // [failed_edit_file quoting 429 text, generate_image succeeding] — must stay ready with 1 call.
  const brain2 = makeBrainDir(t);
  writeTranscript(brain2, 'conv-edit-error-and-img', [
    {
      type: 'PLANNER_RESPONSE',
      created_at: sameSecond,
      tool_calls: [{ name: 'edit_file' }, { name: 'generate_image' }]
    },
    {
      type: 'GENERIC',
      status: 'ERROR',
      created_at: sameSecond,
      content: 'Encountered error in step execution: target not found: "image generation quota exceeded, try again later: RESOURCE_EXHAUSTED (code 429): reset after 4h0m0s"'
    },
    {
      type: 'GENERIC',
      status: 'DONE',
      created_at: sameSecond,
      content: 'Saved image.'
    }
  ], base);
  const tracker2 = createNeoBananaTracker({ directory: brain2, scanThrottleMs: 0 });
  const okAfterEditErr = tracker2.readCurrent(base + 10_000);
  assert.equal(okAfterEditErr.state, 'ready');
  assert.equal(okAfterEditErr.recentCalls5h, 1);

  // 4+ tool batch where generate_image is last.
  const brain3 = makeBrainDir(t);
  writeTranscript(brain3, 'conv-batch-5', [
    {
      type: 'PLANNER_RESPONSE',
      created_at: sameSecond,
      tool_calls: [
        { name: 'read_file' },
        { name: 'read_file' },
        { name: 'run_command' },
        { name: 'edit_file' },
        { name: 'generate_image' }
      ]
    },
    { type: 'GENERIC', status: 'DONE', created_at: sameSecond, content: '1' },
    { type: 'GENERIC', status: 'DONE', created_at: sameSecond, content: '2' },
    { type: 'GENERIC', status: 'DONE', created_at: sameSecond, content: '3' },
    { type: 'GENERIC', status: 'DONE', created_at: sameSecond, content: '4' },
    {
      type: 'GENERIC',
      status: 'ERROR',
      created_at: sameSecond,
      content: 'Encountered error in step execution: image failed to generate: IMAGE_SAFETY'
    }
  ], base);
  const tracker3 = createNeoBananaTracker({ directory: brain3, scanThrottleMs: 0 });
  const batchBlocked = tracker3.readCurrent(base + 10_000);
  assert.equal(batchBlocked.state, 'blocked');
  assert.equal(batchBlocked.recentCalls5h, 1);
});

test('parallel generate_image calls count accurately and slow >60s calls are not double-counted', t => {
  const brainDir = makeBrainDir(t);
  const base = Date.parse('2026-12-22T03:00:00.000Z');
  writeTranscript(brainDir, 'conv-parallel-imgs', [
    {
      type: 'PLANNER_RESPONSE',
      created_at: new Date(base).toISOString(),
      tool_calls: [{ name: 'generate_image' }, { name: 'generate_image' }]
    },
    {
      type: 'GENERIC',
      status: 'DONE',
      created_at: new Date(base + 95_000).toISOString(),
      content: 'Image 1 saved.'
    },
    {
      type: 'GENERIC',
      status: 'DONE',
      created_at: new Date(base + 105_000).toISOString(),
      content: 'Image 2 saved.'
    }
  ], base + 105_000);

  const tracker = createNeoBananaTracker({ directory: brainDir, scanThrottleMs: 0 });
  const status = tracker.readCurrent(base + 120_000);
  assert.equal(status.state, 'ready');
  assert.equal(status.recentCalls5h, 2);
});

test('Completed At timestamp wins over created_at and later events win timestamp ties', t => {
  const brainDir = makeBrainDir(t);
  const base = Date.parse('2026-12-22T03:30:00.000Z');
  const tEarly = new Date(base).toISOString();
  const tLater = new Date(base + 30_000).toISOString();

  writeTranscript(brainDir, 'conv-completed-at', [
    {
      type: 'PLANNER_RESPONSE',
      created_at: tEarly,
      tool_calls: [{ name: 'generate_image' }]
    },
    {
      type: 'GENERIC',
      status: 'ERROR',
      created_at: tEarly,
      content: `Completed At: ${tLater}\nEncountered error in step execution: image failed to generate: transport error (Unavailable, HTTP 503): No capacity available for model gemini-nano-banana-3 on the server`
    }
  ], base + 30_000);
  const tracker = createNeoBananaTracker({ directory: brainDir, scanThrottleMs: 0 });
  const busy = tracker.readCurrent(base + 40_000);
  assert.equal(busy.state, 'server_busy');
  assert.equal(busy.lastEventAt, tLater);

  // Equal timestamps: later step (success) wins over earlier step (503).
  writeTranscript(brainDir, 'conv-tie-break', [
    {
      type: 'PLANNER_RESPONSE',
      created_at: tLater,
      tool_calls: [{ name: 'generate_image' }, { name: 'generate_image' }]
    },
    {
      type: 'GENERIC',
      status: 'ERROR',
      created_at: tLater,
      content: 'Encountered error in step execution: image failed to generate: transport error (Unavailable, HTTP 503): No capacity available for model gemini-nano-banana-3 on the server'
    },
    {
      type: 'GENERIC',
      status: 'DONE',
      created_at: tLater,
      content: 'Saved image.'
    }
  ], base + 30_000);
  const tied = tracker.readCurrent(base + 40_000);
  assert.equal(tied.state, 'ready');
});

test('merges transcript_full.jsonl with newer transcript.jsonl tail', t => {
  const brainDir = makeBrainDir(t);
  const base = Date.parse('2026-12-22T03:45:00.000Z');
  writeTranscript(brainDir, 'conv-dual', [
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(base).toISOString(),
      tool_calls: [{ name: 'generate_image' }]
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'DONE',
      created_at: new Date(base + 5_000).toISOString(),
      content: 'Image 1 saved.'
    }
  ], base + 5_000, 'transcript_full.jsonl');

  writeTranscript(brainDir, 'conv-dual', [
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'DONE',
      created_at: new Date(base + 5_000).toISOString(),
      content: 'Image 1 saved.'
    },
    {
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(base + 15_000).toISOString(),
      tool_calls: [{ name: 'generate_image' }]
    },
    {
      step_index: 4,
      type: 'GENERIC',
      status: 'ERROR',
      created_at: new Date(base + 20_000).toISOString(),
      content: 'Encountered error in step execution: image failed to generate: transport error (Unavailable, HTTP 503): No capacity available for model gemini-nano-banana-3 on the server'
    }
  ], base + 20_000, 'transcript.jsonl');

  const tracker = createNeoBananaTracker({ directory: brainDir, scanThrottleMs: 0 });
  const status = tracker.readCurrent(base + 25_000);
  assert.equal(status.state, 'server_busy');
  assert.equal(status.recentCalls5h, 2);
});

test('active conversation refreshes immediately on context etag change within scanThrottleMs', t => {
  const brainDir = makeBrainDir(t);
  const base = Date.parse('2026-12-22T03:55:00.000Z');
  writeTranscript(brainDir, 'conv-active', [
    {
      type: 'PLANNER_RESPONSE',
      created_at: new Date(base).toISOString(),
      tool_calls: [{ name: 'generate_image' }]
    },
    {
      type: 'GENERIC',
      status: 'DONE',
      created_at: new Date(base + 2_000).toISOString(),
      content: 'Image saved.'
    }
  ], base + 2_000);

  const tracker = createNeoBananaTracker({ directory: brainDir, scanThrottleMs: 15_000 });
  const first = tracker.readCurrent(base + 3_000, 'conv-active', 'etag-1');
  assert.equal(first.state, 'ready');
  assert.equal(first.recentCalls5h, 1);

  writeTranscript(brainDir, 'conv-active', [
    {
      type: 'PLANNER_RESPONSE',
      created_at: new Date(base).toISOString(),
      tool_calls: [{ name: 'generate_image' }]
    },
    {
      type: 'GENERIC',
      status: 'DONE',
      created_at: new Date(base + 2_000).toISOString(),
      content: 'Image saved.'
    },
    {
      type: 'GENERIC',
      status: 'ERROR',
      created_at: new Date(base + 4_000).toISOString(),
      content: 'Encountered error in step execution: image failed to generate: transport error (Unavailable, HTTP 503): No capacity available for model gemini-nano-banana-3 on the server'
    }
  ], base + 4_000);

  // Same etag stays throttled.
  assert.equal(tracker.readCurrent(base + 5_000, 'conv-active', 'etag-1').state, 'ready');
  // Changed etag refreshes active conversation immediately.
  const refreshed = tracker.readCurrent(base + 5_000, 'conv-active', 'etag-2');
  assert.equal(refreshed.state, 'server_busy');
  assert.equal(refreshed.recentCalls5h, 2);
});

test('ignores prose/command/plan false positives and clears earlier errors on newer success', t => {
  const brainDir = makeBrainDir(t);
  const base = Date.parse('2026-12-22T04:00:00.000Z');

  writeTranscript(brainDir, 'conv-meta', [
    {
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      created_at: new Date(base).toISOString(),
      content: 'Why did generate_image fail with RESOURCE_EXHAUSTED (code 429) and HTTP 503 UNAVAILABLE and IMAGE_SAFETY?'
    },
    {
      type: 'PLANNER_RESPONSE',
      created_at: new Date(base + 5_000).toISOString(),
      content: 'Research summary: HTTP 503 No capacity available for model gemini-nano-banana-3, IMAGE_SAFETY, NO_IMAGE.'
    },
    {
      type: 'GENERIC',
      status: 'DONE',
      source: 'MODEL',
      created_at: new Date(base + 6_000).toISOString(),
      content: 'Command exited with code 0.\nCommand output:\nEncountered error in step execution: image failed to generate: transport error (Internal, HTTP 500): INTERNAL\nimage generation quota exceeded, try again later: transport error (ResourceExhausted, HTTP 429): reset after 4h44m39s'
    },
    {
      type: 'SYSTEM_MESSAGE',
      source: 'SYSTEM',
      status: 'DONE',
      created_at: new Date(base + 7_000).toISOString(),
      content: '<SYSTEM_MESSAGE>\n<plan>\nimage failed to generate: with HTTP 500 / INTERNAL\n(image-generator) RESOURCE_EXHAUSTED (code 429): Resets in 3h11m56s.\n</plan>\n</SYSTEM_MESSAGE>'
    }
  ], base + 7_000);

  const tracker = createNeoBananaTracker({ directory: brainDir, scanThrottleMs: 0 });
  const clean = tracker.readCurrent(base + 10_000);
  assert.equal(clean.state, 'ready');
  assert.equal(clean.recentCalls5h, 0);

  writeTranscript(brainDir, 'conv-503-then-ok', [
    {
      type: 'GENERIC',
      status: 'ERROR',
      created_at: new Date(base + 20_000).toISOString(),
      content: 'Encountered error in step execution: image failed to generate: transport error (Unavailable, HTTP 503): No capacity available for model gemini-nano-banana-3 on the server'
    },
    {
      type: 'PLANNER_RESPONSE',
      created_at: new Date(base + 60_000).toISOString(),
      tool_calls: [{ name: 'generate_image' }]
    },
    {
      type: 'GENERIC',
      status: 'DONE',
      created_at: new Date(base + 65_000).toISOString(),
      content: 'Saved generated image successfully.'
    }
  ], base + 65_000);

  const recovered = tracker.readCurrent(base + 70_000);
  assert.equal(recovered.state, 'ready');
  assert.equal(recovered.recentCalls5h, 2);
});

test('neoBananaPresentation formats all states, auto-expires quota, localizes copy across all 5 locales, and uses Neon Banana label', () => {
  const now = Date.parse('2026-12-22T06:00:00.000Z');
  const resetAt = new Date(now + 4 * 3_600_000 + 44 * 60_000).toISOString();

  const ready = neoBananaPresentation(null, now, 'en');
  assert.equal(ready.state, 'ready');
  assert.equal(ready.tone, 'ready');
  assert.equal(ready.badgeLabel, 'Ready');
  assert.equal(ready.pulse, false);
  assert.equal(ready.callsText, '');
  assert.equal(ready.tooltip, 'Neon Banana ready');
  assert.doesNotMatch(ready.tooltip, /nano banana/i);

  const quota = neoBananaPresentation({
    state: 'quota_reached',
    httpStatus: 429,
    quotaScope: 'image_bucket',
    resetAt,
    recentCalls5h: 4
  }, now, 'en');
  assert.equal(quota.tone, 'error');
  assert.equal(quota.badgeLabel, 'Quota reached');
  assert.equal(quota.pulse, true);
  assert.equal(quota.callsText, '×4 (5h)');
  assert.equal(quota.metaKind, 'countdown');
  assert.equal(quota.metaText, '4h 44m 0s');
  assert.match(quota.metaTitle, /Resets in 4h 44m/);
  assert.match(quota.tooltip, /Image quota exhausted \(HTTP 429\)/);
  assert.equal(formatNeoBananaCountdown(new Date(now + (4 * 3600 + 30 * 60 + 46) * 1000).toISOString(), now), '4h 30m 46s');
  assert.equal(formatNeoBananaCountdown(new Date(now + (15 * 60 + 5) * 1000).toISOString(), now), '15m 5s');
  assert.equal(formatNeoBananaCountdown(new Date(now + 45 * 1000).toISOString(), now), '45s');
  assert.equal(formatNeoBananaCountdown(new Date(now - 1_000).toISOString(), now), null);
  assert.equal(formatNeoBananaCountdown('', now), null);

  const expired = resolveEffectiveNeoBananaStatus({
    state: 'quota_reached',
    resetAt: new Date(now - 1_000).toISOString(),
    recentCalls5h: 2
  }, now);
  assert.equal(expired.state, 'ready');
  assert.equal(expired.resetAt, undefined);

  const busy = neoBananaPresentation({
    state: 'server_busy',
    httpStatus: 503,
    model: 'gemini-nano-banana-3',
    lastEventAt: new Date(now - 2 * 60_000).toISOString(),
    recentCalls5h: 1
  }, now, 'en');
  assert.equal(busy.tone, 'warning');
  assert.equal(busy.badgeLabel, 'Server busy · 503');
  assert.equal(busy.metaKind, '');
  assert.equal(busy.metaText, '2m ago');
  assert.equal(busy.pulse, true);

  const timeout = neoBananaPresentation({
    state: 'error',
    httpStatus: 504,
    lastEventAt: new Date(now - 20_000).toISOString(),
    recentCalls5h: 0
  }, now, 'en');
  assert.equal(timeout.badgeLabel, 'Timeout · 504');
  assert.equal(timeout.metaText, 'Just now');
  assert.equal(timeout.pulse, false);

  const blocked = neoBananaPresentation({
    state: 'blocked',
    errorCode: 'IMAGE_SAFETY',
    lastEventAt: new Date(now - 5 * 60_000).toISOString(),
    recentCalls5h: 0
  }, now, 'en');
  assert.equal(blocked.tone, 'muted');
  assert.equal(blocked.badgeLabel, 'Safety block');
  assert.equal(blocked.metaText, '5m ago');

  assert.equal(formatNeoBananaAge(new Date(now - 10_000).toISOString(), now, 'en'), 'Just now');
  assert.equal(formatNeoBananaAge(new Date(now - 5 * 60_000).toISOString(), now, 'en'), '5m ago');
  assert.equal(formatNeoBananaAge(new Date(now - 2 * 3_600_000).toISOString(), now, 'en'), '2h ago');
  assert.equal(formatNeoBananaAge('', now, 'en'), null);

  const locales = [
    ['zh', {
      ready: '就绪', tooltip: 'Neon Banana 已就绪', calls: '5h 内 3 次', readyWithCalls: 'Neon Banana 已就绪 · 5h 内 3 次',
      quota: '额度已满', imgTip: '生图额度已耗尽（HTTP 429）', baseTip: '基础额度已达上限（HTTP 429）',
      busy: '服务器繁忙 · 503', busyTip: 'Google 服务器 gemini-nano-banana-3 容量不足',
      timeout: '超时 · 504', err: '错误 · 500', errTip: '临时生图错误（HTTP 500）',
      blocked: '安全拦截', blockTip: '上一张图片被拦截（IMAGE_SAFETY）',
      justNow: '刚刚', minAgo: '5 分钟前', hourAgo: '2 小时前'
    }],
    ['zh-TW', {
      ready: '就緒', tooltip: 'Neon Banana 已就緒', calls: '5h 內 3 次', readyWithCalls: 'Neon Banana 已就緒 · 5h 內 3 次',
      quota: '額度已滿', imgTip: '生圖額度已耗盡（HTTP 429）', baseTip: '基礎額度已達上限（HTTP 429）',
      busy: '伺服器忙碌 · 503', busyTip: 'Google 伺服器 gemini-nano-banana-3 容量不足',
      timeout: '逾時 · 504', err: '錯誤 · 500', errTip: '暫時性生圖錯誤（HTTP 500）',
      blocked: '安全攔截', blockTip: '上一張圖片被攔截（IMAGE_SAFETY）',
      justNow: '剛剛', minAgo: '5 分鐘前', hourAgo: '2 小時前'
    }],
    ['ja', {
      ready: '準備完了', tooltip: 'Neon Banana は利用可能です', calls: '直近5時間で 3 回', readyWithCalls: 'Neon Banana は利用可能です · 直近5時間で 3 回',
      quota: '利用枠上限', imgTip: '画像生成の利用枠を使い切りました（HTTP 429）', baseTip: '基本利用枠の上限に達しました（HTTP 429）',
      busy: 'サーバー混雑 · 503', busyTip: 'Google サーバーの gemini-nano-banana-3 容量が不足しています',
      timeout: 'タイムアウト · 504', err: 'エラー · 500', errTip: '一時的な画像生成エラー（HTTP 500）',
      blocked: 'セーフティブロック', blockTip: '直前の画像がブロックされました（IMAGE_SAFETY）',
      justNow: 'たった今', minAgo: '5分前', hourAgo: '2時間前'
    }],
    ['ko', {
      ready: '준비됨', tooltip: 'Neon Banana 사용 가능', calls: '5시간 내 3회', readyWithCalls: 'Neon Banana 사용 가능 · 5시간 내 3회',
      quota: '한도 도달', imgTip: '이미지 생성 한도를 소진했습니다 (HTTP 429)', baseTip: '기본 할당량 한도에 도달했습니다 (HTTP 429)',
      busy: '서버 혼잡 · 503', busyTip: 'Google 서버 gemini-nano-banana-3 용량이 부족합니다',
      timeout: '시간 초과 · 504', err: '오류 · 500', errTip: '일시적 이미지 생성 오류 (HTTP 500)',
      blocked: '안전 차단', blockTip: '이전 이미지가 차단됨 (IMAGE_SAFETY)',
      justNow: '방금 전', minAgo: '5분 전', hourAgo: '2시간 전'
    }]
  ];

  for (const [lang, expected] of locales) {
    const locReady = neoBananaPresentation({ state: 'ready', recentCalls5h: 0 }, now, lang);
    assert.equal(locReady.badgeLabel, expected.ready, lang);
    assert.equal(locReady.tooltip, expected.tooltip, lang);
    assert.doesNotMatch(locReady.tooltip, /nano banana/i);

    const locReadyCalls = neoBananaPresentation({ state: 'ready', recentCalls5h: 3 }, now, lang);
    assert.equal(locReadyCalls.callsText, '×3 (5h)', lang);
    assert.equal(locReadyCalls.tooltip, expected.readyWithCalls, lang);

    const locImgQuota = neoBananaPresentation({ state: 'quota_reached', httpStatus: 429, quotaScope: 'image_bucket' }, now, lang);
    assert.equal(locImgQuota.badgeLabel, expected.quota, lang);
    assert.equal(locImgQuota.tooltip, expected.imgTip, lang);

    const locBaseQuota = neoBananaPresentation({ state: 'quota_reached', httpStatus: 429, quotaScope: 'baseline' }, now, lang);
    assert.equal(locBaseQuota.tooltip, expected.baseTip, lang);

    const locBusy = neoBananaPresentation({ state: 'server_busy', httpStatus: 503, model: 'gemini-nano-banana-3', lastEventAt: new Date(now - 5 * 60_000).toISOString() }, now, lang);
    assert.equal(locBusy.badgeLabel, expected.busy, lang);
    assert.equal(locBusy.tooltip, expected.busyTip, lang);
    assert.equal(locBusy.metaText, expected.minAgo, lang);

    const locTimeout = neoBananaPresentation({ state: 'error', httpStatus: 504, lastEventAt: new Date(now - 10_000).toISOString() }, now, lang);
    assert.equal(locTimeout.badgeLabel, expected.timeout, lang);
    assert.equal(locTimeout.metaText, expected.justNow, lang);

    const locErr = neoBananaPresentation({ state: 'error', httpStatus: 500, lastEventAt: new Date(now - 5 * 60_000).toISOString() }, now, lang);
    assert.equal(locErr.badgeLabel, expected.err, lang);
    assert.equal(locErr.tooltip, expected.errTip, lang);
    assert.equal(locErr.metaText, expected.minAgo, lang);
    assert.equal(formatNeoBananaAge(new Date(now - 2 * 3_600_000).toISOString(), now, lang), expected.hourAgo, lang);

    const locBlocked = neoBananaPresentation({ state: 'blocked', errorCode: 'IMAGE_SAFETY', lastEventAt: new Date(now - 5 * 60_000).toISOString() }, now, lang);
    assert.equal(locBlocked.badgeLabel, expected.blocked, lang);
    assert.equal(locBlocked.tooltip, expected.blockTip, lang);
  }
});

test('unified config defaults showNeoBananaStatus to true and persists updates', t => {
  const dir = makeBrainDir(t);
  const configPath = join(dir, 'unified-config.json');
  assert.equal(readUnifiedConfig(configPath).showNeoBananaStatus, true);
  assert.equal(setUnifiedConfig({ showNeoBananaStatus: false }, configPath), true);
  assert.equal(readUnifiedConfig(configPath).showNeoBananaStatus, false);
  assert.equal(setUnifiedConfig({ showNeoBananaStatus: true }, configPath), true);
  assert.equal(readUnifiedConfig(configPath).showNeoBananaStatus, true);
});

test('ignores inner-line baseline 429 in SYSTEM_MESSAGE wrappers, unpaired shell/edit_file errors, and mid-body Completed At', t => {
  const brainDir = makeBrainDir(t);
  const base = Date.parse('2026-12-25T20:00:00.000Z');
  writeTranscript(brainDir, 'conv-hardening', [
    {
      type: 'SYSTEM_MESSAGE',
      source: 'SYSTEM',
      status: 'DONE',
      created_at: new Date(base).toISOString(),
      content: '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-25T20:00:00Z sender=conv-hardening/task-10 content=Command exited with code 0.\nCommand output:\n[Message] timestamp=2026-12-25T19:55:00Z sender=system content=The subagent Helper (image-generator) encountered an error: RESOURCE_EXHAUSTED (code 429): Resets in 3h11m56s.\n</SYSTEM_MESSAGE>'
    },
    {
      type: 'SYSTEM_MESSAGE',
      source: 'SYSTEM',
      status: 'DONE',
      created_at: new Date(base + 1_000).toISOString(),
      content: '<SYSTEM_MESSAGE>\n<plan>\n[Message] timestamp=2026-12-25T19:56:00Z sender=system content=The subagent Helper (image-generator) encountered an error: RESOURCE_EXHAUSTED (code 429): Resets in 2h0m0s.\n</plan>\n</SYSTEM_MESSAGE>'
    },
    {
      type: 'GENERIC',
      status: 'ERROR',
      exit_code: 1,
      created_at: new Date(base + 2_000).toISOString(),
      content: 'image generation quota exceeded, try again later: RESOURCE_EXHAUSTED (code 429): Your quota will reset after 4h.'
    },
    {
      type: 'GENERIC',
      status: 'ERROR',
      created_at: new Date(base + 3_000).toISOString(),
      content: 'Created At: 2026-12-25T20:00:03Z\nCompleted At: 2026-12-25T20:00:04Z\nCommand exited with code 1.\nEncountered error in step execution: image failed to generate: Unavailable, HTTP 503: No capacity available for model gemini-nano-banana-3'
    },
    {
      type: 'GENERIC',
      status: 'ERROR',
      created_at: new Date(base + 4_000).toISOString(),
      content: 'Target not found in scripts/neo-banana.mjs:\nimage generation quota exceeded, try again later: RESOURCE_EXHAUSTED (code 429): Your quota will reset after 4h.'
    }
  ], base + 5_000);

  const tracker = createNeoBananaTracker({ directory: brainDir, scanThrottleMs: 0 });
  const clean = tracker.readCurrent(base + 10_000);
  assert.equal(clean.state, 'ready');
  assert.equal(clean.recentCalls5h, 0);

  // Mid-body Completed At must not override step.created_at.
  const stepAt = Date.parse('2026-12-25T20:05:00.000Z');
  writeTranscript(brainDir, 'conv-midbody-completed', [
    {
      type: 'PLANNER_RESPONSE',
      created_at: new Date(stepAt - 1_000).toISOString(),
      tool_calls: [{ name: 'generate_image' }]
    },
    {
      type: 'GENERIC',
      status: 'ERROR',
      created_at: new Date(stepAt).toISOString(),
      content: 'Encountered error in step execution: image failed to generate: transport error (Unavailable, HTTP 503): No capacity available for model gemini-nano-banana-3\nLog quote: Completed At: 2026-12-25T20:59:59Z'
    }
  ], stepAt);

  const status = tracker.readCurrent(stepAt + 5_000);
  assert.equal(status.state, 'server_busy');
  assert.equal(status.lastEventAt, new Date(stepAt).toISOString());
});

test('resolveEffectiveNeoBananaStatus enforces client-side TTL for server_busy, error, blocked, and countdown-less quota_reached', () => {
  const base = Date.parse('2026-12-25T20:00:00.000Z');
  const iso = new Date(base).toISOString();

  assert.equal(resolveEffectiveNeoBananaStatus({ state: 'server_busy', lastEventAt: iso, httpStatus: 503 }, base + 14 * 60_000).state, 'server_busy');
  const expiredBusy = resolveEffectiveNeoBananaStatus({ state: 'server_busy', lastEventAt: iso, httpStatus: 503 }, base + 15 * 60_000);
  assert.equal(expiredBusy.state, 'ready');
  assert.equal(expiredBusy.httpStatus, undefined);

  assert.equal(resolveEffectiveNeoBananaStatus({ state: 'error', lastEventAt: iso, httpStatus: 500 }, base + 9 * 60_000).state, 'error');
  assert.equal(resolveEffectiveNeoBananaStatus({ state: 'error', lastEventAt: iso, httpStatus: 500 }, base + 10 * 60_000).state, 'ready');

  assert.equal(resolveEffectiveNeoBananaStatus({ state: 'blocked', lastEventAt: iso, errorCode: 'IMAGE_SAFETY' }, base + 9 * 60_000).state, 'blocked');
  assert.equal(resolveEffectiveNeoBananaStatus({ state: 'blocked', lastEventAt: iso, errorCode: 'IMAGE_SAFETY' }, base + 10 * 60_000).state, 'ready');

  assert.equal(resolveEffectiveNeoBananaStatus({ state: 'quota_reached', lastEventAt: iso, httpStatus: 429 }, base + 9 * 60_000).state, 'quota_reached');
  assert.equal(resolveEffectiveNeoBananaStatus({ state: 'quota_reached', lastEventAt: iso, httpStatus: 429 }, base + 10 * 60_000).state, 'ready');
});

test('extracts non-default model name from HTTP 503 capacity error', t => {
  const brainDir = makeBrainDir(t);
  const t0 = Date.parse('2026-12-25T21:00:00.000Z');
  writeTranscript(brainDir, 'conv-503-model', [
    {
      type: 'PLANNER_RESPONSE',
      created_at: new Date(t0 - 1_000).toISOString(),
      tool_calls: [{ name: 'generate_image' }]
    },
    {
      type: 'GENERIC',
      status: 'ERROR',
      created_at: new Date(t0).toISOString(),
      content: 'Encountered error in step execution: image failed to generate: transport error (Unavailable, HTTP 503): No capacity available for model gemini-nano-banana-4 on the server: UNAVAILABLE (code 503)'
    }
  ], t0);

  const tracker = createNeoBananaTracker({ directory: brainDir, scanThrottleMs: 0 });
  const busy = tracker.readCurrent(t0 + 5_000);
  assert.equal(busy.state, 'server_busy');
  assert.equal(busy.model, 'gemini-nano-banana-4');
  assert.equal(busy.httpStatus, 503);
});

test('out-of-order explicitly named tool results match queued calls without double-counting', t => {
  const brainDir = makeBrainDir(t);
  const t0 = Date.parse('2026-12-25T21:05:00.000Z');
  writeTranscript(brainDir, 'conv-ooo-tools', [
    {
      type: 'PLANNER_RESPONSE',
      created_at: new Date(t0).toISOString(),
      tool_calls: [{ name: 'generate_image' }, { name: 'read_file' }]
    },
    {
      type: 'GENERIC',
      tool_name: 'read_file',
      status: 'DONE',
      created_at: new Date(t0 + 1_000).toISOString(),
      content: 'Read file content.'
    },
    {
      type: 'GENERIC',
      tool_name: 'generate_image',
      status: 'DONE',
      created_at: new Date(t0 + 2_000).toISOString(),
      content: 'Saved generated image.'
    }
  ], t0 + 2_000);

  const tracker = createNeoBananaTracker({ directory: brainDir, scanThrottleMs: 0 });
  const status = tracker.readCurrent(t0 + 5_000);
  assert.equal(status.state, 'ready');
  assert.equal(status.recentCalls5h, 1);
});

test('preserves distinct same-second compact-tail 503 row when step_index is absent', t => {
  const brainDir = makeBrainDir(t);
  const t0 = Date.parse('2026-12-25T21:10:00.000Z');
  const iso = new Date(t0).toISOString();
  const plannerRow = {
    type: 'PLANNER_RESPONSE',
    created_at: iso,
    tool_calls: [{ name: 'generate_image' }]
  };
  const errorRow = {
    type: 'GENERIC',
    status: 'ERROR',
    created_at: iso,
    content: 'Encountered error in step execution: image failed to generate: transport error (Unavailable, HTTP 503): No capacity available for model gemini-nano-banana-4 on the server: UNAVAILABLE (code 503)'
  };

  writeTranscript(brainDir, 'conv-same-sec-compact', [plannerRow], t0, 'transcript_full.jsonl');
  writeTranscript(brainDir, 'conv-same-sec-compact', [plannerRow, errorRow], t0 + 1_000, 'transcript.jsonl');

  const tracker = createNeoBananaTracker({ directory: brainDir, scanThrottleMs: 0 });
  const status = tracker.readCurrent(t0 + 5_000);
  assert.equal(status.state, 'server_busy');
  assert.equal(status.model, 'gemini-nano-banana-4');
  assert.equal(status.recentCalls5h, 1);
});
