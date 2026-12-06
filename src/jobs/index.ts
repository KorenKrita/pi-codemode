export { JobHandle, JobManager } from "./manager.ts";
export type { JobManagerOptions, JobSnapshot, LaunchOptions, WaitResult } from "./manager.ts";
export {
  checkSurviveSupport, COLD_WAKE_PREFIX, DEFAULT_KILL_AFTER_MS, DEFAULT_WAIT_FOR_MS, formatColdWakeElapsed,
  formatColdWakeEnvelope, formatMiddleTruncatedOutput, HEAD_CAPTURE_BYTES, MAX_KILL_AFTER_MS,
  MAX_OUTPUT_LOG_BYTES, MAX_TAIL_BYTES, MAX_TIMEOUT_LINKED_WAIT_MS, parseColdWakeEnvelope,
  resolveControlEndpoint, sliceHead, sliceTail, T3_MCP_TOOL_WRAPPER_PREFIX, TIMEOUT_WAIT_GRACE_MS,
} from "./protocol.ts";
export type {
  Adoption, ColdWakeConfig, ColdWakeEnvelope, ControlRequest, ControlResponse, ExitReceipt, HandoffReceipt,
  JobStatus, KillReason, ParentMessage, Policy, ReadyMessage, SupervisorInit, SupervisorMessage, TailOptions,
} from "./protocol.ts";
