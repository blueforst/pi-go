/** Pi can start another run (retry, compaction recovery or follow-up) after agent_end. */
export function isTerminalSessionEvent(event: Record<string, unknown>): boolean {
  if (event.type === 'agent_error' || event.type === 'agent_settled') return true;
  if (event.awaitingSettlement === true) return false;
  // Older agents don't emit agent_settled. An aborted retry may be their last event.
  return (event.type === 'agent_end' && event.willRetry !== true) ||
    (event.type === 'auto_retry_end' && event.success === false);
}

/** Events after which retained session usage may have changed. */
export function affectsHostUsage(event: Record<string, unknown>): boolean {
  return event.type === 'session_deleted' || event.type === 'session_rewound' ||
    event.type === 'agent_end' || isTerminalSessionEvent(event);
}
