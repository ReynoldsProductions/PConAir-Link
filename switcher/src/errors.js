// Errors shared by the runner, the schedule runtime and the HTTP API.

export class CommandError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** Free text from the console (user name or "api-key"): keep it log-safe rather than refusing the request. */
export function cleanActor(value) {
  if (value === undefined || value === null) return 'operator';
  if (typeof value !== 'string') throw new CommandError(400, '"actor" must be a string');
  const clean = value.replace(/[^\w .@:+-]/g, '_').slice(0, 64).trim();
  return clean || 'operator';
}
