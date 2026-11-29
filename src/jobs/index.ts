export { JobHandle, JobManager } from "./manager.ts";
export type { JobManagerOptions, JobSnapshot, LaunchOptions, WaitResult } from "./manager.ts";
export {
  checkSurviveSupport, DEFAULT_KILL_AFTER_MS, DEFAULT_WAIT_FOR_MS, MAX_KILL_AFTER_MS, resolveControlEndpoint, sliceTail,
} from "./protocol.ts";
export type {
  Adoption, ControlRequest, ControlResponse, ExitReceipt, HandoffReceipt, JobStatus, KillReason, ParentMessage,
  Policy, ReadyMessage, SupervisorInit, SupervisorMessage, TailOptions,
} from "./protocol.ts";
