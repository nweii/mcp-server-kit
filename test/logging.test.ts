// Unit suite for the audit-logging module: argument summarization and field redaction, the JSONL
// record shapes written for tool calls and feedback, the enabled/suppress gates, and the
// registerLogged wrapper's timing + outcome capture around a tool handler.
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createAuditLog, runAsCaller } from '../src/index.js';
import type { AuditLogConfig, AuditLogMode, ToolResult } from '../src/index.js';

const REDACTED = ['content', 'value', 'template', 'find', 'fields'];
const dirs: Array<string> = [];

function freshDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'kit-audit-'));
  dirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function readJsonl(dir: string, file: string): Array<Record<string, unknown>> {
  const path = join(dir, file);
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line) as Record<string, unknown>);
}

describe('summarizeArgs', () => {
  const { summarizeArgs } = createAuditLog({ logDir: freshDir(), redactedFields: REDACTED });

  test('passes through short strings, numbers, booleans, null', () => {
    expect(summarizeArgs({ path: 'a/foo.md', limit: 50, exact: true, x: null })).toEqual({
      path: 'a/foo.md',
      limit: 50,
      exact: true,
      x: null,
    });
  });

  test('truncates long strings to a length marker', () => {
    const result = summarizeArgs({ query: 'a'.repeat(200) }) as Record<string, string>;
    expect(result.query).toBe('<str:200chars>');
  });

  test('redacts a configured field regardless of length', () => {
    const result = summarizeArgs({ path: 'foo.md', content: 'short body' }) as Record<string, string>;
    expect(result.path).toBe('foo.md');
    expect(result.content).toBe('<redacted:10chars>');
  });

  test('redacts non-string values as a typed marker', () => {
    const result = summarizeArgs({ value: { complex: 'object' } }) as Record<string, string>;
    expect(result.value).toBe('<redacted:object>');
  });

  test('recurses into arrays and nested objects, keeping siblings of redacted keys', () => {
    const result = summarizeArgs({
      updates: [{ path: 'a.md', fields: { status: 'private' } }],
    }) as { updates: Array<Record<string, string>> };
    expect(result.updates[0].path).toBe('a.md');
    expect(result.updates[0].fields).toBe('<redacted:object>');
  });

  test('redacts nothing when no redactedFields are configured', () => {
    const { summarizeArgs: plain } = createAuditLog({ logDir: freshDir() });
    expect(plain({ content: 'visible' })).toEqual({ content: 'visible' });
  });
});

describe('logToolCall / logFeedback records', () => {
  test('a tool-call record carries ts, tool, summarized args, ok, duration, and error', () => {
    const dir = freshDir();
    const log = createAuditLog({ logDir: dir, redactedFields: REDACTED });
    log.logToolCall({ tool: 'demo', args: { content: 'secret' }, ok: false, duration_ms: 7, error: 'nope' });
    const [rec] = readJsonl(dir, 'tool-calls.jsonl');
    expect(typeof rec.ts).toBe('string');
    expect(rec.tool).toBe('demo');
    expect(rec.args).toEqual({ content: '<redacted:6chars>' });
    expect(rec.ok).toBe(false);
    expect(rec.duration_ms).toBe(7);
    expect(rec.error).toBe('nope');
  });

  test('a successful tool call omits the error key', () => {
    const dir = freshDir();
    const log = createAuditLog({ logDir: dir });
    log.logToolCall({ tool: 'demo', args: {}, ok: true, duration_ms: 1 });
    const [rec] = readJsonl(dir, 'tool-calls.jsonl');
    expect('error' in rec).toBe(false);
  });

  test('feedback returns false when skipped or the file cannot be written', () => {
    const dir = freshDir();
    const entry = { goal: 'g', attempted: 'a', stuck_on: 's' };
    for (const config of [{ enabled: () => false }, { suppressWrites: () => true }, { feedbackFile: '.' }]) {
      expect(createAuditLog({ logDir: dir, ...config }).logFeedback(entry)).toBe(false);
    }
    expect(readJsonl(dir, 'feedback.jsonl')).toEqual([]);
  });

  test('feedback goes to feedback.jsonl with a timestamp', () => {
    const dir = freshDir();
    const log = createAuditLog({ logDir: dir });
    expect(log.logFeedback({ goal: 'g', attempted: 'a', stuck_on: 's', suggested_tool: 't' })).toBe(true);
    const [rec] = readJsonl(dir, 'feedback.jsonl');
    expect(rec).toMatchObject({ goal: 'g', attempted: 'a', stuck_on: 's', suggested_tool: 't' });
    expect(typeof rec.ts).toBe('string');
  });
});

describe('enabled / suppressWrites gates', () => {
  test('nothing is written when enabled() is false; isLoggingEnabled reflects it', () => {
    const dir = freshDir();
    const log = createAuditLog({ logDir: dir, enabled: () => false });
    expect(log.isLoggingEnabled()).toBe(false);
    log.logToolCall({ tool: 'demo', args: {}, ok: true, duration_ms: 1 });
    expect(existsSync(join(dir, 'tool-calls.jsonl'))).toBe(false);
  });

  test('nothing is written when suppressWrites() is true', () => {
    const dir = freshDir();
    const log = createAuditLog({ logDir: dir, suppressWrites: () => true });
    log.logToolCall({ tool: 'demo', args: {}, ok: true, duration_ms: 1 });
    expect(existsSync(join(dir, 'tool-calls.jsonl'))).toBe(false);
  });
});

describe('maxBytes', () => {
  // Writes one tool call per name, and reports which names each generation of the file holds.
  function writeTools(dir: string, names: Array<string>, config: Partial<AuditLogConfig> = {}) {
    const log = createAuditLog({ logDir: dir, ...config });
    for (const tool of names) log.logToolCall({ tool, ok: true, duration_ms: 1 });
  }
  const tools = (dir: string, file: string) => readJsonl(dir, file).map(r => r.tool);

  // The size of one record with a one-character tool name.
  function recordBytes(): number {
    const dir = freshDir();
    writeTools(dir, ['a']);
    return statSync(join(dir, 'tool-calls.jsonl')).size;
  }

  test('files grow without rotating when unset', () => {
    const dir = freshDir();
    writeTools(dir, ['a', 'b', 'c']);
    expect(tools(dir, 'tool-calls.jsonl')).toEqual(['a', 'b', 'c']);
    expect(readdirSync(dir)).toEqual(['tool-calls.jsonl']);
  });

  test('a write that would cross the limit lands in a fresh file; one that reaches it exactly does not rotate', () => {
    const dir = freshDir();
    writeTools(dir, ['a', 'b', 'c'], { maxBytes: recordBytes() * 2 });
    expect(tools(dir, 'tool-calls.jsonl.1')).toEqual(['a', 'b']);
    expect(tools(dir, 'tool-calls.jsonl')).toEqual(['c']);
  });

  test('the limit counts bytes, not characters', () => {
    const dir = freshDir();
    // 'é' is one character and two bytes, so two such records exceed two one-byte-name records.
    writeTools(dir, ['é', 'é'], { maxBytes: recordBytes() * 2 });
    expect(tools(dir, 'tool-calls.jsonl.1')).toEqual(['é']);
  });

  test('a file left by an earlier process counts toward the limit', () => {
    const dir = freshDir();
    writeTools(dir, ['a']);
    writeTools(dir, ['b'], { maxBytes: recordBytes() });
    expect(tools(dir, 'tool-calls.jsonl.1')).toEqual(['a']);
    expect(tools(dir, 'tool-calls.jsonl')).toEqual(['b']);
  });

  test('a second rotation replaces the earlier .1', () => {
    const dir = freshDir();
    writeTools(dir, ['a', 'b', 'c'], { maxBytes: recordBytes() });
    expect(tools(dir, 'tool-calls.jsonl.1')).toEqual(['b']);
    expect(tools(dir, 'tool-calls.jsonl')).toEqual(['c']);
    expect(readdirSync(dir)).toHaveLength(2);
  });

  test('overridden filenames rotate under their own names', () => {
    const dir = freshDir();
    const log = createAuditLog({ logDir: dir, maxBytes: 1, toolCallsFile: 'calls.log', feedbackFile: 'notes.log' });
    for (let i = 0; i < 2; i++) {
      log.logToolCall({ tool: 'a', ok: true, duration_ms: 1 });
      log.logFeedback({ goal: 'g', attempted: 'a', stuck_on: 's' });
    }
    expect(readdirSync(dir).sort()).toEqual(['calls.log', 'calls.log.1', 'notes.log', 'notes.log.1']);
  });

  test('a failed rename reports the error and still appends the record', () => {
    const dir = freshDir();
    mkdirSync(join(dir, 'tool-calls.jsonl.1')); // a file can't be renamed over a directory
    const stderr = spyOn(console, 'error').mockImplementation(() => {});
    try {
      writeTools(dir, ['a', 'b'], { maxBytes: 1 });
      expect(stderr).toHaveBeenCalledTimes(1);
    } finally {
      stderr.mockRestore();
    }
    expect(tools(dir, 'tool-calls.jsonl')).toEqual(['a', 'b']);
  });

  test('rejects a limit that is not a positive integer', () => {
    for (const maxBytes of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => createAuditLog({ logDir: freshDir(), maxBytes })).toThrow(RangeError);
    }
  });
});

// A minimal stand-in for McpServer.registerTool: captures the wrapped handler so the test can call it.
function fakeServer() {
  let wrapped: ((args: unknown) => Promise<ToolResult>) | undefined;
  return {
    server: { registerTool: (_name: string, _def: unknown, handler: (args: unknown) => Promise<ToolResult>) => { wrapped = handler; } },
    call: (args: unknown) => wrapped!(args),
  };
}

describe('registerLogged', () => {
  test('records a successful call with its outcome and passes the result through', async () => {
    const dir = freshDir();
    const log = createAuditLog({ logDir: dir, redactedFields: REDACTED });
    const { server, call } = fakeServer();
    const result: ToolResult = { content: [{ type: 'text', text: 'ok' }] };
    log.registerLogged(server as any, 'demo', {}, async () => result);
    expect(await call({ path: 'x.md', content: 'body' })).toBe(result);
    const [rec] = readJsonl(dir, 'tool-calls.jsonl');
    expect(rec.tool).toBe('demo');
    expect(rec.ok).toBe(true);
    expect(rec.args).toEqual({ path: 'x.md', content: '<redacted:4chars>' });
  });

  test('records an isError result with its suggestion text', async () => {
    const dir = freshDir();
    const log = createAuditLog({ logDir: dir });
    const { server, call } = fakeServer();
    log.registerLogged(server as any, 'demo', {}, async () => ({ content: [{ type: 'text', text: 'try foo' }], isError: true }));
    await call({});
    const [rec] = readJsonl(dir, 'tool-calls.jsonl');
    expect(rec.ok).toBe(false);
    expect(rec.error).toBe('try foo');
  });

  test('records a thrown error and rethrows', async () => {
    const dir = freshDir();
    const log = createAuditLog({ logDir: dir });
    const { server, call } = fakeServer();
    log.registerLogged(server as any, 'demo', {}, async () => { throw new Error('boom'); });
    await expect(call({})).rejects.toThrow('boom');
    const [rec] = readJsonl(dir, 'tool-calls.jsonl');
    expect(rec.ok).toBe(false);
    expect(rec.error).toBe('boom');
  });
});

describe('metadata mode', () => {
  test('rejects an unknown mode at construction', () => {
    expect(() => createAuditLog({ logDir: freshDir(), mode: 'invalid' as AuditLogMode })).toThrow(RangeError);
  });

  test('logToolCall keeps ts, tool, ok, duration_ms and omits args and error', () => {
    const dir = freshDir();
    const log = createAuditLog({ logDir: dir, mode: 'metadata', redactedFields: REDACTED });
    log.logToolCall({
      tool: 'search',
      args: { secret_key: 'short-val', nested: { content: 'hidden body' } },
      ok: false,
      duration_ms: 19,
      error: 'failed while reading private/note.md',
    });
    log.logToolCall({ tool: 'ping', ok: true, duration_ms: 2 });

    const raw = readFileSync(join(dir, 'tool-calls.jsonl'), 'utf8');
    expect(raw).not.toContain('secret_key');
    expect(raw).not.toContain('short-val');
    expect(raw).not.toContain('hidden body');
    expect(raw).not.toContain('private/note.md');

    const [failed, ok] = readJsonl(dir, 'tool-calls.jsonl');
    expect(Object.keys(failed).sort()).toEqual(['duration_ms', 'ok', 'tool', 'ts']);
    expect(failed).toMatchObject({ tool: 'search', ok: false, duration_ms: 19 });
    expect(Object.keys(ok).sort()).toEqual(['duration_ms', 'ok', 'tool', 'ts']);
    expect(ok).toMatchObject({ tool: 'ping', ok: true, duration_ms: 2 });
  });

  test('registerLogged omits argument keys, values, and error text for ok, isError, and thrown calls', async () => {
    const dir = freshDir();
    const log = createAuditLog({ logDir: dir, mode: 'metadata' });
    const okSrv = fakeServer();
    const errSrv = fakeServer();
    const throwSrv = fakeServer();

    const okResult: ToolResult = { content: [{ type: 'text', text: 'done' }] };
    const errResult: ToolResult = { content: [{ type: 'text', text: 'missing path/secret.md' }], isError: true };
    log.registerLogged(okSrv.server as any, 'read', {}, async () => okResult);
    log.registerLogged(errSrv.server as any, 'edit', {}, async () => errResult);
    log.registerLogged(throwSrv.server as any, 'sync', {}, async () => {
      throw new Error('token=abc123 rejected');
    });

    expect(await okSrv.call({ custom_arg: 'hello' })).toBe(okResult);
    expect(await errSrv.call({ target_field: 'secret-value' })).toBe(errResult);
    await expect(throwSrv.call({ token_hint: 'abc123' })).rejects.toThrow('token=abc123 rejected');

    const raw = readFileSync(join(dir, 'tool-calls.jsonl'), 'utf8');
    for (const forbidden of ['custom_arg', 'hello', 'target_field', 'secret-value', 'missing path/secret.md', 'token_hint', 'abc123']) {
      expect(raw).not.toContain(forbidden);
    }

    const records = readJsonl(dir, 'tool-calls.jsonl');
    expect(records).toHaveLength(3);
    expect(records.map(r => ({ tool: r.tool, ok: r.ok }))).toEqual([
      { tool: 'read', ok: true },
      { tool: 'edit', ok: false },
      { tool: 'sync', ok: false },
    ]);
    for (const rec of records) {
      expect(Object.keys(rec).sort()).toEqual(['duration_ms', 'ok', 'tool', 'ts']);
      expect(typeof rec.ts).toBe('string');
      expect(typeof rec.duration_ms).toBe('number');
    }
  });

  test('logFeedback writes nothing and does not create feedback.jsonl', () => {
    const dir = join(freshDir(), 'nested-logs');
    const log = createAuditLog({ logDir: dir, mode: 'metadata' });
    expect(log.logFeedback({ goal: 'find private file', attempted: 'search', stuck_on: 'missing filter', suggested_tool: 'filter' })).toBe(false);
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(join(dir, 'feedback.jsonl'))).toBe(false);
  });

  test('keeps caller fields on tool calls while omitting content and skipping feedback', () => {
    const dir = freshDir();
    const log = createAuditLog({ logDir: dir, mode: 'metadata' });
    runAsCaller({ clientId: 'client-1', clientName: 'TestClient', kind: 'dynamic', scopes: [] }, () => {
      log.logToolCall({ tool: 'demo', args: { query: 'private' }, ok: true, duration_ms: 4 });
      log.logFeedback({ goal: 'g', attempted: 'a', stuck_on: 's' });
    });
    const [rec] = readJsonl(dir, 'tool-calls.jsonl');
    expect(Object.keys(rec).sort()).toEqual(['client', 'client_name', 'duration_ms', 'ok', 'tool', 'ts']);
    expect(rec).toMatchObject({ client: 'client-1', client_name: 'TestClient', tool: 'demo', ok: true, duration_ms: 4 });
    expect(existsSync(join(dir, 'feedback.jsonl'))).toBe(false);
  });

  test('respects enabled and suppressWrites gates in metadata mode', () => {
    const dir = freshDir();
    createAuditLog({ logDir: dir, mode: 'metadata', enabled: () => false }).logToolCall({
      tool: 'demo',
      ok: true,
      duration_ms: 1,
    });
    createAuditLog({ logDir: dir, mode: 'metadata', suppressWrites: () => true }).logToolCall({
      tool: 'demo',
      ok: true,
      duration_ms: 1,
    });
    expect(existsSync(join(dir, 'tool-calls.jsonl'))).toBe(false);
  });

  test('explicit summary mode preserves summarized args, error text, and feedback', () => {
    const dir = freshDir();
    const log = createAuditLog({ logDir: dir, mode: 'summary', redactedFields: REDACTED });
    log.logToolCall({ tool: 'demo', args: { path: 'a.md', content: 'secret' }, ok: false, duration_ms: 3, error: 'bad input' });
    log.logFeedback({ goal: 'g', attempted: 'a', stuck_on: 's' });
    const [call] = readJsonl(dir, 'tool-calls.jsonl');
    expect(call.args).toEqual({ path: 'a.md', content: '<redacted:6chars>' });
    expect(call.error).toBe('bad input');
    expect(readJsonl(dir, 'feedback.jsonl')).toHaveLength(1);
  });
});

describe('sanitizeError', () => {
  test('transforms error text with tool context across logToolCall, isError, and thrown errors', async () => {
    const dir = freshDir();
    const seen: Array<{ text: string; tool: string }> = [];
    const log = createAuditLog({
      logDir: dir,
      sanitizeError: (text, ctx) => {
        seen.push({ text, tool: ctx.tool });
        return `${ctx.tool}: ${text.split('\n')[0]}`;
      },
    });

    log.logToolCall({ tool: 'direct', args: { path: 'a.md' }, ok: false, duration_ms: 2, error: 'headline\nprivate line' });
    log.logToolCall({ tool: 'ok_call', args: {}, ok: true, duration_ms: 1 });

    const errSrv = fakeServer();
    const throwSrv = fakeServer();
    const errResult: ToolResult = { content: [{ type: 'text', text: 'duplicate heading\npreview: secret' }], isError: true };
    log.registerLogged(errSrv.server as any, 'edit', {}, async () => errResult);
    log.registerLogged(throwSrv.server as any, 'parse', {}, async () => {
      throw new Error('bad yaml\nsalary: 180000');
    });

    expect(await errSrv.call({ path: 'note.md' })).toBe(errResult);
    await expect(throwSrv.call({ path: 'note.md' })).rejects.toThrow('bad yaml\nsalary: 180000');

    expect(seen).toEqual([
      { text: 'headline\nprivate line', tool: 'direct' },
      { text: 'duplicate heading\npreview: secret', tool: 'edit' },
      { text: 'bad yaml\nsalary: 180000', tool: 'parse' },
    ]);

    const raw = readFileSync(join(dir, 'tool-calls.jsonl'), 'utf8');
    expect(raw).not.toContain('private line');
    expect(raw).not.toContain('preview: secret');
    expect(raw).not.toContain('180000');

    const records = readJsonl(dir, 'tool-calls.jsonl');
    expect(records.map(r => r.error)).toEqual([
      'direct: headline',
      undefined,
      'edit: duplicate heading',
      'parse: bad yaml',
    ]);
  });

  test('omits error when sanitizeError returns undefined or an empty string', () => {
    const dir = freshDir();
    const log = createAuditLog({
      logDir: dir,
      sanitizeError: (_text, ctx) => (ctx.tool === 'drop_undef' ? undefined : ''),
    });
    log.logToolCall({ tool: 'drop_undef', args: { path: 'a.md' }, ok: false, duration_ms: 1, error: 'secret 1' });
    log.logToolCall({ tool: 'drop_empty', args: { path: 'b.md' }, ok: false, duration_ms: 1, error: 'secret 2' });
    const records = readJsonl(dir, 'tool-calls.jsonl');
    expect(records).toHaveLength(2);
    for (const rec of records) {
      expect('error' in rec).toBe(false);
      expect(rec.ok).toBe(false);
    }
    expect(records[0].args).toEqual({ path: 'a.md' });
  });

  test('fails closed and omits error without breaking the tool call when sanitizeError throws', async () => {
    const dir = freshDir();
    const log = createAuditLog({
      logDir: dir,
      sanitizeError: () => {
        throw new Error('sanitizer bug');
      },
    });
    const errSrv = fakeServer();
    const throwSrv = fakeServer();
    const errResult: ToolResult = { content: [{ type: 'text', text: 'sensitive error' }], isError: true };
    log.registerLogged(errSrv.server as any, 'edit', {}, async () => errResult);
    log.registerLogged(throwSrv.server as any, 'boom', {}, async () => {
      throw new Error('original failure');
    });

    expect(await errSrv.call({ path: 'a.md' })).toBe(errResult);
    await expect(throwSrv.call({ path: 'b.md' })).rejects.toThrow('original failure');

    const raw = readFileSync(join(dir, 'tool-calls.jsonl'), 'utf8');
    expect(raw).not.toContain('sensitive error');
    expect(raw).not.toContain('original failure');
    const records = readJsonl(dir, 'tool-calls.jsonl');
    expect(records).toHaveLength(2);
    expect('error' in records[0]).toBe(false);
    expect('error' in records[1]).toBe(false);
  });

  test('is not called in metadata mode', () => {
    const dir = freshDir();
    let called = false;
    const log = createAuditLog({
      logDir: dir,
      mode: 'metadata',
      sanitizeError: () => {
        called = true;
        return 'should not appear';
      },
    });
    log.logToolCall({ tool: 'demo', args: { x: 1 }, ok: false, duration_ms: 1, error: 'secret' });
    expect(called).toBe(false);
    const [rec] = readJsonl(dir, 'tool-calls.jsonl');
    expect('error' in rec).toBe(false);
  });
});
