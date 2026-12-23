# Audit logging

`createAuditLog(config)` provides an opt-in append-only JSONL audit trail for tool calls and user feedback. Its `registerLogged` wrapper times each tool handler and records its outcome.

Two logging modes control what reaches disk:

- **`'summary'` (default).** Debugging and tool-design log for trusted environments. Writes `tool-calls.jsonl` (timestamp, tool name, summarized arguments, outcome, duration, and error text) and `feedback.jsonl` under `logDir`.
- **`'metadata'`.** Operational audit log that keeps tool arguments, error text, and feedback prose off disk.

Records written during an `/mcp` request include `client` (the caller's `clientId`) and, when the client declared one, `client_name` (see [Know who is calling](auth.md#know-who-is-calling)).

## Configure createAuditLog

Create an audit logger and register tools through `registerLogged` inside `createApp`'s `registerTools` callback:

```ts
import { createAuditLog, jsonResult } from 'mcp-server-kit';

const { registerLogged, logFeedback, isLoggingEnabled } = createAuditLog({
  logDir: process.env.LOG_DIR ?? './logs',
  // Argument names whose values may carry user content; redacted at any depth.
  redactedFields: ['content', 'value'],
  enabled: () => process.env.LOG_ENABLED !== 'false',
  suppressWrites: () => process.env.NODE_ENV === 'test',
});

// Inside registerTools(server):
registerLogged(server, 'my_tool', def, async (args) => jsonResult(await doWork(args)));
```

## Summary mode and redaction

In `'summary'` mode, argument summarization keeps log lines compact. Strings longer than 80 characters are replaced with `<str:Nchars>`. Any property whose exact key name appears in `redactedFields` is replaced with `<redacted:Nchars>`, `<redacted:type>`, or `<redacted>` at any nesting depth. Short strings remain verbatim unless their field name is listed in `redactedFields`, so include every field name that can hold user content or secrets.

By default in `'summary'` mode, tool error text from both `isError: true` results and thrown errors is written unredacted. Pass `sanitizeError` to trim or drop error messages in `'summary'` mode, or switch to `mode: 'metadata'` when no tool inputs, error text, or feedback should be written to disk. Do not rely on `redactedFields` alone as a privacy boundary in `'summary'` mode.

## Metadata mode

Set `mode: 'metadata'` to record caller attribution and tool outcomes without writing inputs or error details:

- **Kept fields.** Timestamp (`ts`), tool name (`tool`), success flag (`ok`), and duration in milliseconds (`duration_ms`). When caller information is present, records also include `client` and any client-declared `client_name`. For Cloudflare Access, `client` contains the Managed OAuth client ID, the user's email for a session without OAuth, or the service token's Client ID.
- **Omitted data.** Tool argument keys and values and all error text from both thrown errors and `isError: true` results are omitted for both `registerLogged` and direct `logToolCall` calls. Calls to `logFeedback` return `false` without writing to disk.

## Limit log size

By default the JSONL files grow for as long as the server runs. Set `maxBytes` to cap each one:

```ts
createAuditLog({ logDir: './logs', maxBytes: 5_000_000 });
```

When a write would take a file past the limit, the kit renames the file to `<name>.1` (for example `tool-calls.jsonl.1`), replacing any earlier `.1`, and writes the record to a fresh file. Each log therefore keeps at most two generations, and older records are deleted. Copy the `.1` file elsewhere first if you need a full history.

A single record larger than `maxBytes` is still written whole. If a rename fails, the error goes to stderr and the record is appended to the existing file. Give each server process its own `logDir`, because two processes rotating the same file can discard records early.

## createAuditLog options

| Option | Type | Notes |
| --- | --- | --- |
| `logDir` | `string` | Directory for JSONL files. Created lazily on the first write. |
| `mode` | `'summary' \| 'metadata'?` | Detail level for written records. `'summary'` (default) logs summarized arguments, error text, and feedback. `'metadata'` omits `args`, omits `error`, and skips `feedback.jsonl` writes. |
| `redactedFields` | `Iterable<string>?` | Argument names redacted by exact key at any nesting depth. Applies in `'summary'` mode and `summarizeArgs()`, and is unused when writing records in `'metadata'` mode. Defaults to redacting nothing. |
| `sanitizeError` | `((error: string, ctx: { tool: string }) => string \| undefined)?` | Optional filter for error text in `'summary'` mode, applied to both `registerLogged` and direct `logToolCall`. Returning `undefined`, returning `''`, or throwing omits `error`. Ignored in `'metadata'` mode. Defaults to persisting error text verbatim. |
| `toolCallsFile` | `string?` | Filename for tool-call records. Defaults to `tool-calls.jsonl`. |
| `feedbackFile` | `string?` | Filename for feedback records. Defaults to `feedback.jsonl`. |
| `maxBytes` | `number?` | Size limit in bytes for each JSONL file, as a positive integer; anything else throws a `RangeError`. See [Limit log size](#limit-log-size). Defaults to no limit. |
| `enabled` | `(() => boolean)?` | Evaluated on each call. Returning `false` disables writes and causes `isLoggingEnabled()` to return `false`. Defaults to always enabled. |
| `suppressWrites` | `(() => boolean)?` | Evaluated on each write. Returning `true` skips disk writes while still evaluating summarization (for test runs). Defaults to `false`. |

`logFeedback(entry)` accepts `{ goal, attempted, stuck_on, suggested_tool? }`. Check its boolean return value before acknowledging a feedback report to a client. It returns `true` only after the append succeeds, and `false` when logging is disabled, writes are suppressed, `mode` is `'metadata'`, or the file append fails.

The returned `AuditLogger` exposes `registerLogged`, `logToolCall`, `logFeedback`, `summarizeArgs`, and `isLoggingEnabled`.
