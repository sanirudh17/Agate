/** Base typed error for universal agent failures. */
export class AgentError extends Error {
  constructor(message, code = "agent_error", cause) {
    super(message, cause ? { cause } : undefined);
    this.name = this.constructor.name;
    this.code = code;
  }
}

/** Raised when an active or paused session is stopped by the user or caller. */
export class StoppedError extends AgentError {
  constructor(reason = "stopped") {
    super(`Agent run ${reason}`, "stopped");
    this.reason = reason;
  }
}

/** Raised when a tool requires an explicit permission that is not enabled. */
export class PermissionError extends AgentError {
  constructor(message) {
    super(message, "permission_denied");
  }
}

/** Raised when tool discovery, validation, or execution fails. */
export class ToolError extends AgentError {
  constructor(message, tool, cause) {
    super(message, "tool_error", cause);
    this.tool = tool;
  }
}

/** Raised when a brain fails to initialize, call a model, or produce a valid decision. */
export class BrainError extends AgentError {
  constructor(message, cause) {
    super(message, "brain_error", cause);
  }
}

/** Raised when a product adapter encounters an unsupported operation or transport failure. */
export class AdapterError extends AgentError {
  constructor(message, adapter, cause) {
    super(message, "adapter_error", cause);
    this.adapter = adapter;
  }
}
