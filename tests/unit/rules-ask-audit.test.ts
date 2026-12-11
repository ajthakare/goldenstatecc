/**
 * Unit Tests: every question sent to the Rules Assistant is audit logged, with
 * who asked and what it used, and never with the question itself.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import Anthropic from '@anthropic-ai/sdk';
import type { HandlerResponse } from '@netlify/functions';

const audit: unknown[][] = [];
vi.mock('../../src/utils/auditLog', () => ({ addAuditLog: async (...args: unknown[]) => void audit.push(args) }));

let admin = true;
vi.mock('../../netlify/functions/_admin-auth', () => ({ isCurrentAdmin: async () => admin }));
vi.mock('../../src/middleware/auth', () => ({
  sessionFromHeaders: () => ({ userId: 'a1', email: 'admin@example.com', role: 'admin', username: 'Test Admin' }),
}));

// The real SDK (so its error classes are real), with only the API call stubbed
const create = vi.spyOn(Anthropic.Messages.prototype, 'create');

const QUESTION = 'Is a secret-word no-ball a free hit?';
const ask = async (question = QUESTION) => {
  const { handler } = await import('../../netlify/functions/rules-ask');
  const event = { httpMethod: 'POST', headers: {}, body: JSON.stringify({ question }) };
  return (await handler(event as any, {} as any, () => {})) as HandlerResponse;
};

beforeEach(() => {
  audit.length = 0;
  admin = true;
  create.mockReset();
  vi.stubEnv('ANTHROPIC_API_KEY', 'test-key');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('rules-ask audit log', () => {
  it('logs who asked, the model and the tokens, but not the question', async () => {
    create.mockResolvedValue({
      model: 'claude-haiku-5-5',
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'Yes.', citations: null }],
      usage: { input_tokens: 12, output_tokens: 34, cache_creation_input_tokens: 0, cache_read_input_tokens: 160000 },
    } as any);

    expect((await ask()).statusCode).toBe(200);
    expect(audit).toHaveLength(1);
    const [who, action, , , details] = audit[0];
    expect(who).toBe('Test Admin');
    expect(action).toBe('rules_question');
    expect(details).toMatchObject({
      model: 'claude-haiku-5-5',
      inputTokens: 12,
      outputTokens: 34,
      cacheWriteTokens: 0,
      cacheReadTokens: 160000,
      stopReason: 'end_turn',
    });
    expect(JSON.stringify(audit)).not.toContain('secret-word');
  });

  it('logs a failed question with the reason', async () => {
    const message = 'You have reached your specified workspace API usage limits.';
    create.mockRejectedValue(new Anthropic.BadRequestError(400, undefined, message, new Headers()));

    expect((await ask()).statusCode).toBeGreaterThanOrEqual(500);
    expect(audit).toHaveLength(1);
    expect(audit[0][1]).toBe('rules_question_failed');
    expect(audit[0][4]).toMatchObject({ status: 400, error: expect.stringContaining('usage limits') });
    expect(JSON.stringify(audit)).not.toContain('secret-word');
  });

  it('logs nothing when no question reaches Claude', async () => {
    admin = false;
    expect((await ask()).statusCode).toBe(403);
    admin = true;
    expect((await ask('  ')).statusCode).toBe(400);
    expect(create).not.toHaveBeenCalled();
    expect(audit).toHaveLength(0);
  });
});
