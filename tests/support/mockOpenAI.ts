/**
 * Local mock of the OpenAI chat-completions endpoint, for tests only (127.0.0.1, random port).
 * No real OpenAI request is ever made: the backend's OPENAI_BASE_URL points here, and the env rules
 * refuse a non-local OpenAI address when APP_ENV=test.
 *
 * Records every request: the model, the prompt text and the attached PDF (decoded), so tests can
 * check exactly what would have left the server (e.g. that an attached PDF has at most 12 pages).
 * Behaviour per request comes from a queue (`next`); the default is a valid JSON reply with every
 * field of the asked schema set to null except a few sample values.
 */
import http from 'node:http';
import { AddressInfo } from 'node:net';

export interface RecordedRequest {
  model: string;
  prompt: string;
  pdf: Buffer | null;
  at: number;
}
export type Behaviour =
  | { kind: 'json'; content: Record<string, unknown> }
  | { kind: 'raw'; content: string }
  | { kind: 'status'; status: number; code?: string; message?: string }
  | { kind: 'delay'; ms: number; then?: Behaviour };

export class MockOpenAI {
  readonly requests: RecordedRequest[] = [];
  readonly next: Behaviour[] = [];
  /** The insurance type the default reply "detects". */
  detect: string | null = 'Motor';
  private server?: http.Server;

  async start(): Promise<string> {
    this.server = http.createServer((req, res) => {
      if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) {
        res.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => void this.answer(Buffer.concat(chunks), res));
    });
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}/v1`;
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }

  private async answer(body: Buffer, res: http.ServerResponse) {
    const json = JSON.parse(body.toString('utf8'));
    const parts = json.messages?.[0]?.content ?? [];
    const prompt = parts.find((p: { type: string }) => p.type === 'text')?.text ?? '';
    const file = parts.find((p: { type: string }) => p.type === 'file')?.file?.file_data as string | undefined;
    this.requests.push({ model: json.model, prompt, pdf: file ? Buffer.from(file.replace(/^data:application\/pdf;base64,/, ''), 'base64') : null, at: Date.now() });
    let behaviour: Behaviour = this.next.shift() ?? { kind: 'json', content: defaultReply(prompt, this.detect) };
    while (behaviour.kind === 'delay') {
      await new Promise((r) => setTimeout(r, (behaviour as { ms: number }).ms));
      if (res.destroyed || res.writableEnded) return;
      behaviour = (behaviour as { then?: Behaviour }).then ?? { kind: 'json', content: defaultReply(prompt, this.detect) };
    }
    if (res.destroyed) return;
    if (behaviour.kind === 'status') {
      res.writeHead(behaviour.status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: behaviour.message ?? 'mock error', type: 'invalid_request_error', code: behaviour.code ?? null } }));
      return;
    }
    const content = behaviour.kind === 'json' ? JSON.stringify(behaviour.content) : behaviour.content;
    res.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({ id: 'chatcmpl-mock', object: 'chat.completion', created: 0, model: json.model, choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] })
    );
  }
}

/** A valid reply: the keys from the prompt's JSON structure, a few sample values, the rest null. */
export const defaultReply = (prompt: string, detect: string | null = 'Motor'): Record<string, unknown> => {
  const keys = [...prompt.matchAll(/^"([a-z_]+)":/gm)].map((m) => m[1]).filter((k) => k !== '_source_pages');
  const reply: Record<string, unknown> = Object.fromEntries(keys.map((k) => [k, k === 'additional_details' ? {} : null]));
  reply.detected_insurance_type = detect;
  if ('customer_name' in reply) reply.customer_name = 'Sample Holder';
  if ('policy_number' in reply) reply.policy_number = 'SAMPLE-0001';
  if ('total_premium' in reply) reply.total_premium = 11800;
  if ('policy_start_date' in reply) reply.policy_start_date = '2026-01-01';
  reply._source_pages = { customer_name: 1, policy_number: 1, total_premium: 2, policy_start_date: 99 };
  return reply;
};
