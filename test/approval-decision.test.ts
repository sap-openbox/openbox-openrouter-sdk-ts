/**
 * Only a decision Core is known to send may settle an approval.
 *
 * The poll used the lenient verdict parser, whose default is `allow`, so a
 * reply like `{"verdict":"weird"}` approved the call. Anything outside the
 * known vocabulary is now treated as still pending.
 */

import { describe, expect, it } from 'vitest';

import { createOpenBoxGovernance } from '../src/openrouter';
import type { OpenBoxRequestOptions, OpenBoxTransport } from '../src/transport';
import { GovernanceHaltError } from '../src/verdict';

/** Asks for approval at the tool start, or on the tool's own HTTP request. */
class Core implements OpenBoxTransport {
  polls = 0;
  constructor(
    private readonly where: 'tool' | 'http',
    private readonly replies: Array<Record<string, unknown>>,
  ) {}
  async request<T>(options: OpenBoxRequestOptions): Promise<T> {
    if (options.path.endsWith('/approval')) {
      const reply = this.replies[Math.min(this.polls++, this.replies.length - 1)];
      return reply as T;
    }
    const body = (options.body ?? {}) as Record<string, unknown>;
    const asked =
      body.activity_type === 'payment' &&
      body.event_type === 'ActivityStarted' &&
      (body.hook_trigger === true) === (this.where === 'http');
    return (asked ? { arm: 'require_approval', approval_id: 'a1' } : { arm: 'allow' }) as T;
  }
}

// Set once, before the SDK patches `fetch`: it does so a single time per process.
let paid = 0;
globalThis.fetch = (async () => {
  paid++;
  return new Response('{}');
}) as typeof fetch;

async function pay(where: 'tool' | 'http', replies: Array<Record<string, unknown>>) {
  const core = new Core(where, replies);
  paid = 0;
  const openbox = createOpenBoxGovernance({
    transport: core,
    agentName: 'approval-decision-test',
    instrumentHttp: where === 'http',
    instrumentDatabases: false,
    instrumentFileIo: false,
    logger: { warn: () => undefined },
    hitl: { enabled: true, pollIntervalMs: 1, timeoutMs: 60 },
  });
  let error: unknown = null;
  try {
    const [tool] = openbox.tools([
      { name: 'payment', execute: async () => fetch('https://pay.example/charge') },
    ]);
    await openbox.callModel(
      async () => {
        await (tool.execute as (input: unknown) => Promise<unknown>)({ amount: 1 }).catch((err) => {
          error = err;
        });
        return { getText: async () => 'done' };
      },
      {},
      { model: 'm', input: 'pay' },
    );
  } catch (err) {
    error = error ?? err;
  } finally {
    await openbox.close();
  }
  return { paid, polls: core.polls, error };
}

describe.each(['tool', 'http'] as const)('an approval asked for at the %s', (where) => {
  it.each([{ verdict: 'weird' }, { arm: 'approved?' }, { action: 'monitor' }, { verdict: 7 }, {}])(
    'is still pending after %j',
    async (reply) => {
      const { paid, polls, error } = await pay(where, [reply]);
      expect(paid).toBe(0);
      expect(polls).toBeGreaterThan(1);
      expect(String(error)).toContain('timed out');
    },
  );

  it.each([{ verdict: 'allow' }, { action: 'continue' }, { arm: 'ALLOW' }])(
    'is granted by %j, also after an unknown reply',
    async (reply) => {
      expect(await pay(where, [{ verdict: 'weird' }, reply])).toMatchObject({
        paid: 1,
        polls: 2,
        error: null,
      });
    },
  );

  it.each([{ verdict: 'block' }, { arm: 'halt' }, { action: 'stop' }])(
    'is refused by %j',
    async (reply) => {
      const { paid, polls, error } = await pay(where, [reply]);
      expect(paid).toBe(0);
      expect(polls).toBe(1);
      if (where === 'tool') expect(error).toBeInstanceOf(GovernanceHaltError);
      expect(String(error)).toContain('Activity rejected');
    },
  );
});
