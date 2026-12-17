// Covers serving a skills catalog attached in registerTools and the shared subscriptions/listen
// event bus, over HTTP like the other server tests.
import { afterEach, expect, test } from 'bun:test';
import type { Express } from 'express';
import type { Server } from 'node:http';
import { InMemoryServerEventBus } from '@modelcontextprotocol/server';
import { memorySkillFiles, SkillsExtension } from '@modelcontextprotocol/server/ext/skills';
import { createApp } from '../src/index.js';

const open: Array<Server> = [];
const MODERN_ENVELOPE = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientInfo': { name: 'kit-extensions-test', version: '1.0.0' },
  'io.modelcontextprotocol/clientCapabilities': {},
};

const SKILL_MD = '---\nname: notes\ndescription: Take notes.\n---\n\n# Notes\n';
const passThrough = (_req: unknown, _res: unknown, next: () => void) => next();

afterEach(() => {
  for (const s of open.splice(0)) s.close();
});

async function listen(app: Express): Promise<string> {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      open.push(server);
      const addr = server.address();
      resolve(`http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`);
    });
  });
}

function post(base: string, method: string, params: Record<string, unknown> = {}, signal?: AbortSignal): Promise<Response> {
  return fetch(`${base}/mcp`, {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': method },
    body: JSON.stringify({ jsonrpc: '2.0', id: 7, method, params: { ...params, _meta: MODERN_ENVELOPE } }),
  });
}

function rpc(text: string): { result?: any } {
  const data = text.split('\n').find((line) => line.startsWith('data: '));
  return JSON.parse(data ? data.slice(6) : text);
}

async function app(bus?: InMemoryServerEventBus): Promise<string> {
  const skills = await SkillsExtension.load(memorySkillFiles({ 'notes/SKILL.md': SKILL_MD }));

  return listen(createApp({
    name: 'extensions-fixture',
    version: '0.0.0',
    authMiddleware: passThrough as never,
    testMode: true,
    ...(bus ? { bus } : {}),
    registerTools(server) {
      skills.attach(server);
      server.registerResource('note', 'notes://today', { mimeType: 'text/plain' }, async (uri) => ({ contents: [{ uri: uri.href, text: 'today' }] }));
    },
  }));
}

test('a skills catalog attached in registerTools is served: discover declares skills and skills/list returns the catalog', async () => {
  const base = await app();
  const discover = rpc(await (await post(base, 'server/discover')).text());
  expect(discover.result.capabilities.extensions).toHaveProperty(['io.modelcontextprotocol/skills']);

  const list = rpc(await (await post(base, 'skills/list')).text());
  expect(list.result.skills.map((skill: { uri: string }) => skill.uri)).toEqual(['skill://notes/SKILL.md']);
});

test('a resource_updated event published on the supplied bus reaches an open subscriptions/listen stream', async () => {
  const bus = new InMemoryServerEventBus();
  const base = await app(bus);
  const controller = new AbortController();
  const response = await post(base, 'subscriptions/listen', { notifications: { resourceSubscriptions: ['notes://today'] } }, controller.signal);
  expect(response.headers.get('content-type')).toContain('text/event-stream');

  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = '';

  const readUntil = async (needle: string) => {
    while (!text.includes(needle)) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`stream ended before ${needle}`);
      text += decoder.decode(value);
    }
  };

  await readUntil('notifications/subscriptions/acknowledged');
  bus.publish({ kind: 'resource_updated', uri: 'notes://today' });
  await readUntil('notifications/resources/updated');
  expect(text).toContain('notes://today');
  controller.abort();
});
