import { readPiUsage } from '@pi-go/protocol';
import { formatCount } from '../lib/format';
import type { ChatTurn, TurnUsage } from './types';

export function promptTokens(usage?: TurnUsage) {
  if (!usage) return 0;
  return usage.latestInput ?? usage.input + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
}

export function turnTokens(usage?: TurnUsage) {
  if (!usage) return 0;
  return usage.totalTokens ?? usage.input + usage.output + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
}

/** Tool loops may produce several assistant messages per user prompt. Costs
 * and tokens add up, but context occupancy comes from the latest call. */
export function appendTurnUsage(previous: TurnUsage | undefined, raw: unknown): TurnUsage | undefined {
  const next = readPiUsage(raw);
  if (!next) return previous;
  const cost = previous?.cost === undefined && next.cost === undefined
    ? undefined : (previous?.cost ?? 0) + (next.cost ?? 0);
  return {
    input: (previous?.input ?? 0) + next.input,
    output: (previous?.output ?? 0) + next.output,
    cacheRead: (previous?.cacheRead ?? 0) + next.cacheRead,
    cacheWrite: (previous?.cacheWrite ?? 0) + next.cacheWrite,
    totalTokens: turnTokens(previous) + next.totalTokens,
    latestInput: promptTokens(next) || promptTokens(previous),
    requests: (previous?.requests ?? (previous ? 1 : 0)) + 1,
    ...(cost === undefined ? {} : { cost })
  };
}

/** Pi echoes the same assistant messages in agent_end. The snapshot may
 * include queued prompts, so only compare the current user turn. */
export function settledTurnUsage(live: TurnUsage | undefined, messages: Array<Record<string, unknown>>) {
  let start = messages.length;
  while (start > 0 && messages[start - 1]?.role !== 'user') start--;
  let snapshot: TurnUsage | undefined;
  for (let i = start; i < messages.length; i++) {
    const message = messages[i];
    if (message?.role === 'assistant') snapshot = appendTurnUsage(snapshot, message.usage);
  }
  return (snapshot?.requests ?? 0) > (live?.requests ?? 0) ? snapshot : live;
}

export function turnStats(usage: TurnUsage, durationMs?: number) {
  const tps = usage.output && durationMs && durationMs > 0 ? Number((usage.output * 1000 / durationMs).toFixed(1)) : undefined;
  const stats = `${formatCount(turnTokens(usage))} Token · ${formatCount(usage.input)} in · ${formatCount(usage.output)} out`;
  return { stats: tps ? `${stats} · ${tps} tok/s` : stats, tps };
}

export function usageDescription(usage: TurnUsage) {
  return `${usage.requests ?? 1} 次模型调用，共 ${turnTokens(usage)} Token，输入 ${usage.input}，输出 ${usage.output}，缓存读取 ${usage.cacheRead ?? 0}，缓存写入 ${usage.cacheWrite ?? 0}`;
}

export function cacheRate(input: number, read: number, write: number) {
  const prompt = input + read + write;
  return prompt > 0 ? Number((read * 100 / prompt).toFixed(1)) : undefined;
}

export function summarizeTurns(turns: ReadonlyArray<ChatTurn>) {
  let totalInput = 0, totalOutput = 0, cacheRead = 0, cacheWrite = 0, totalTokens = 0, totalCost = 0;
  let latestInput = 0, maxTurnTok = 1;
  let latestTps: number | undefined;
  for (const { usage, tps } of turns) {
    if (usage) {
      totalInput += usage.input;
      totalOutput += usage.output;
      cacheRead += usage.cacheRead ?? 0;
      cacheWrite += usage.cacheWrite ?? 0;
      totalTokens += turnTokens(usage);
      totalCost += usage.cost ?? 0;
      latestInput = promptTokens(usage) || latestInput;
      maxTurnTok = Math.max(maxTurnTok, turnTokens(usage));
    }
    if (tps && tps > 0) latestTps = tps;
  }
  return { totalInput, totalOutput, cacheRead, cacheWrite, totalTokens, totalCost, latestInput, latestTps, maxTurnTok };
}
