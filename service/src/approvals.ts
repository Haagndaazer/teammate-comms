export const APPROVALS = {
  minutes: 15,
  pending: 20,
  pendingPerAgent: 5,
  perAgentPerHour: 10,
  keepMs: 86_400_000,
} as const;

export const APPROVAL_SENDER = "comms-approvals";
export const WAKE_SENDER = "comms-wake";

export interface CloudWakePayload {
  agent: string;
  born: number;
  address: string;
  host: string;
  previous: string | null;
}

export interface ApprovalView {
  sentence: string;
  details: { label: string; value: string; strong?: boolean }[];
  consequence: string;
}

// Everything the person is shown is built here from the stored values, never from text an agent wrote.
export function describeApproval(kind: string, payload: unknown, requestedBy: string): ApprovalView | null {
  if (kind !== "cloud_wake" || !payload || typeof payload !== "object") return null;
  const p = payload as Partial<CloudWakePayload>;
  if (typeof p.agent !== "string" || typeof p.address !== "string" || typeof p.host !== "string") return null;
  return {
    sentence: `Send wake requests for the hosted agent ${p.agent} to ${p.host}`,
    details: [
      { label: "Asked by (a name the agent chose)", value: requestedBy },
      { label: "Agent to be woken", value: p.agent },
      { label: "Host", value: p.host, strong: true },
      { label: "Full address", value: p.address },
      { label: "Replaces", value: p.previous ?? "nothing: no wake address is set" },
    ],
    consequence:
      "If you approve, this service will send a short request to that address whenever this agent receives a message. " +
      "The request contains the agent's name, counts and sender names, never message text. Approve only if you recognise the host.",
  };
}
