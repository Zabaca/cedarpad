// The confirm cards of tainted turns (`server/turn-permissions.ts`): the ask that goes into the
// chat, and the answer that comes back for it. A turn that wants an outward tool waits here for
// the one member who started it. Dependency-free like `chat-hub.ts`, so it is built in a test
// with a fake clock and no bridge.
//
// Three rules, each of which is a way for the ask to be answered by someone it should not be:
//   - only the member who started the turn answers. Any other member, a guest, and a request
//     that names nobody are refused, and a turn with no such member (a guest's, an agent's) is
//     denied at once instead of waiting for an answer nobody may give;
//   - no answer in five minutes is a no;
//   - the card's id is the capability to answer it, so it is random, and is checked against the
//     chat it was asked in.

import type { ChatEvent, ConfirmDecision } from '../shared/chat-wire.ts';
import { isOutsideAuthor } from '../shared/guest-author.ts';
import type { ConfirmRequest } from './turn-permissions.ts';

export const CONFIRM_TIMEOUT_MS = 5 * 60_000;

type Card = Extract<ChatEvent, { kind: 'confirm' }>;

export type AnswerResult = 'ok' | 'unknown' | 'not_starter';

export interface ConfirmBroker {
  /** Put a card in `chatId` and wait for `starter`'s answer. Resolves when it is answered, times
   *  out, or the turn is stopped; `allow` is the only yes. */
  ask(chatId: string, starter: string | null, req: ConfirmRequest): Promise<ConfirmDecision>;
  /** A request's answer to the card `id` of `chatId`. `by` is the edge-stamped author of the request. */
  answer(chatId: string, id: string, by: string | null, allow: boolean): AnswerResult;
  /** The cards of `chatId` that are still open, as they were asked: a tab that opens mid-turn shows them. */
  pending(chatId: string): Card[];
  /** The turn of `chatId` ended: every card still open for it is closed as a no. */
  settle(chatId: string): void;
}

interface Open {
  chatId: string;
  starter: string;
  card: Card;
  finish: (decision: ConfirmDecision) => void;
}

export function createConfirmBroker(opts: { broadcast: (chatId: string, ev: ChatEvent) => void; timeoutMs?: number; newId?: () => string }): ConfirmBroker {
  const timeoutMs = opts.timeoutMs ?? CONFIRM_TIMEOUT_MS;
  const newId = opts.newId ?? (() => crypto.randomUUID());
  const open = new Map<string, Open>();

  return {
    ask(chatId, starter, req) {
      if (!starter || isOutsideAuthor(starter)) return Promise.resolve('deny');
      const card: Card = { kind: 'confirm', id: newId(), tool: req.tool, summary: req.summary, ...(req.detail ? { detail: req.detail } : {}) };
      return new Promise<ConfirmDecision>((resolve) => {
        const finish = (decision: ConfirmDecision) => {
          if (!open.delete(card.id)) return;
          clearTimeout(timer);
          req.signal.removeEventListener('abort', onAbort);
          opts.broadcast(chatId, { ...card, decision });
          resolve(decision);
        };
        const onAbort = () => finish('deny');
        const timer = setTimeout(() => finish('timeout'), timeoutMs);
        open.set(card.id, { chatId, starter, card, finish });
        if (req.signal.aborted) return finish('deny');
        req.signal.addEventListener('abort', onAbort, { once: true });
        opts.broadcast(chatId, card);
      });
    },
    answer(chatId, id, by, allow) {
      const entry = open.get(id);
      if (!entry || entry.chatId !== chatId) return 'unknown';
      if (!by || by !== entry.starter) return 'not_starter';
      entry.finish(allow ? 'allow' : 'deny');
      return 'ok';
    },
    pending: (chatId) => [...open.values()].filter((o) => o.chatId === chatId).map((o) => o.card),
    settle(chatId) {
      for (const o of [...open.values()]) if (o.chatId === chatId) o.finish('deny');
    },
  };
}
