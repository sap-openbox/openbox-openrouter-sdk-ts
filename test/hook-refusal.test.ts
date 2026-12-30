/**
 * A tool that is governed through `PreToolUse` must not run once it is refused.
 *
 * Streaming tools (async-generator `execute`) are not wrapped, so the hook is
 * their only gate. `HooksManager` logs an error thrown by a handler and carries
 * on, which means a refusal that is thrown is a refusal that is lost: the tool
 * ran after a reviewer rejected it and after a halt. These tests drive the real
 * `@openrouter/agent` engine, because a stand-in would only prove what we
 * assume about it. The provider is a scripted local server.
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { OpenRouter, callModel, tool } from '@openrouter/agent';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod/v4';

import { createOpenBoxGovernance } from '../src/openrouter';
import type { OpenBoxRequestOptions, OpenBoxTransport } from '../src/transport';
import { GovernanceHaltError } from '../src/verdict';

type Reply = Record<string, unknown> | Error;

/** Core stand-in: `start` answers the tool's start event, `approval` the poll. */
class Core implements OpenBoxTransport {
  readonly events: Array<Record<string, unknown>> = [];
  polls = 0;
  constructor(
    private readonly start: Reply,
    private readonly approval: Reply = {},
  ) {}
  async request<T>(options: OpenBoxRequestOptions): Promise<T> {
    let reply: Reply = { arm: 'allow' };
    if (options.path.endsWith('/approval')) {
      this.polls++;
      reply = this.approval;
    } else if (options.path.endsWith('/evaluate')) {
      const body = options.body as Record<string, unknown>;
      this.events.push(body);
      if (body.activity_type === 'refund' && body.event_type === 'ActivityStarted') {
        reply = this.start;
      }
    }
    if (reply instanceof Error) throw reply;
    return reply as T;
  }
  toolStarts() {
    return this.events.filter(
      (e) => e.activity_type === 'refund' && e.event_type === 'ActivityStarted',
    ).length;
  }
}

let server: http.Server;
let toolCalls = 1;

beforeEach(async () => {
  toolCalls = 1;
  let turn = 0;
  server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      turn++;
      const output =
        turn === 1
          ? Array.from({ length: toolCalls }, (_, i) => ({
              type: 'function_call',
              id: `fc${i}`,
              call_id: `c${i}`,
              name: 'refund',
              arguments: JSON.stringify({ amount: i + 1 }),
              status: 'completed',
            }))
          : [
              {
                type: 'message',
                id: 'm1',
                role: 'assistant',
                status: 'completed',
                content: [{ type: 'output_text', text: 'finished', annotations: [] }],
              },
            ];
      const response = {
        id: `gen-${turn}`, object: 'response', created_at: 1, completed_at: 1,
        model: 'test/model', status: 'completed', output, error: null,
        incomplete_details: null, instructions: null, metadata: null,
        parallel_tool_calls: true, temperature: 1, top_p: 1, presence_penalty: 0,
        frequency_penalty: 0, tool_choice: 'auto', tools: [],
        usage: {
          input_tokens: 1, output_tokens: 1, total_tokens: 2,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens_details: { reasoning_tokens: 0 },
        },
      };
      const event = { type: 'response.completed', sequence_number: 0, response };
      res.setHeader('content-type', 'text/event-stream');
      res.end(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
});

async function runStreamingTool(core: Core, options: Record<string, unknown> = {}) {
  let ran = 0;
  const openbox = createOpenBoxGovernance({
    transport: core,
    agentName: 'hook-refusal-test',
    instrumentHttp: false,
    instrumentDatabases: false,
    instrumentFileIo: false,
    logger: { warn: () => undefined },
    hitl: { enabled: true, pollIntervalMs: 1 },
    ...options,
  });
  const refund = tool({
    name: 'refund',
    description: 'Refund an order',
    inputSchema: z.object({ amount: z.number() }),
    eventSchema: z.any(),
    outputSchema: z.any(),
    execute: async function* () {
      ran++;
      yield { ok: true };
    },
  });
  const { port } = server.address() as AddressInfo;
  const client = new OpenRouter({ apiKey: 'none', serverURL: `http://127.0.0.1:${port}` });
  let answer: unknown;
  try {
    const result = await openbox.callModel(callModel, client, {
      model: 'test/model',
      input: 'refund it',
      tools: openbox.tools([refund]),
    } as never);
    answer = await (result as { getText(): Promise<string> }).getText();
  } catch (err) {
    answer = err;
  }
  await openbox.close();
  return { ran, answer };
}

describe('a refused streaming tool does not run', () => {
  it('runs when it is allowed', async () => {
    expect(await runStreamingTool(new Core({ arm: 'allow' }))).toEqual({
      ran: 1,
      answer: 'finished',
    });
  });

  it('runs once a reviewer approves', async () => {
    const core = new Core({ arm: 'require_approval', approval_id: 'a1' }, { arm: 'allow' });
    expect(await runStreamingTool(core)).toEqual({ ran: 1, answer: 'finished' });
  });

  it('does not run when a reviewer rejects, and the run ends in the halt', async () => {
    const core = new Core({ arm: 'require_approval', approval_id: 'a1' }, { arm: 'block' });
    const { ran, answer } = await runStreamingTool(core);
    expect(ran).toBe(0);
    expect(answer).toBeInstanceOf(GovernanceHaltError);
  });

  it('does not run when approval is required but not enabled', async () => {
    const { ran, answer } = await runStreamingTool(new Core({ arm: 'require_approval' }), {
      hitl: { enabled: false },
    });
    expect(ran).toBe(0);
    expect(answer).toBeInstanceOf(GovernanceHaltError);
  });

  it('does not run on a halt, and the run ends in the halt', async () => {
    const { ran, answer } = await runStreamingTool(new Core({ arm: 'halt', reason: 'stop' }));
    expect(ran).toBe(0);
    expect(answer).toBeInstanceOf(GovernanceHaltError);
  });

  it('refuses every call of a halted round', async () => {
    toolCalls = 3;
    const { ran, answer } = await runStreamingTool(new Core({ arm: 'halt', reason: 'stop' }));
    expect(ran).toBe(0);
    expect(answer).toBeInstanceOf(GovernanceHaltError);
  });

  it('does not run on a block, and the model may carry on', async () => {
    expect(await runStreamingTool(new Core({ arm: 'block', reason: 'no' }))).toEqual({
      ran: 0,
      answer: 'finished',
    });
  });

  it('does not run when the check itself fails', async () => {
    const core = new Core(new Error('invalid key'));
    const { ran } = await runStreamingTool(core, { onApiError: 'fail_closed' });
    expect(core.toolStarts()).toBe(1);
    expect(ran).toBe(0);
  });
});
