import { describe, expect, test } from 'bun:test';

import { AGENT_CALL_HEADER, CANVAS_AUTHOR_HEADER, agentCallHeaders } from './bridge-wire.ts';

describe('the headers the edge puts on a call for a member’s outside agent', () => {
  // Read by a container from before the frame, which refuses such a caller the source of a
  // Component a guest wrote (canvas ADR-0021, "The release window"). The edge is replaced
  // before the containers, so the MCP door keeps sending it for one release.
  test('carry the member as author and say an agent is the caller', () => {
    expect(agentCallHeaders('u_ada')).toEqual({ [CANVAS_AUTHOR_HEADER]: 'u_ada', [AGENT_CALL_HEADER]: '1' });
    expect(AGENT_CALL_HEADER).toBe('x-canvas-agent');
  });
});
