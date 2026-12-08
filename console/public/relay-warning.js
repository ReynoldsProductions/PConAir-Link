// Pure view-model: why the relay is not serving an enabled input (or null when it is, or can't be told).

const rangeText = (r) => `${r.portMin}-${r.portMax}`;

/** Warning text for one input given the console's `relay` info ({ range, rejected, error }), or null. */
export function relayWarning(input, relay) {
  if (!input?.enabled || !relay) return null;
  const rej = (relay.rejected ?? []).find((r) => r.name === input.name);
  if (rej) return `Not served by the relay: ${rej.error}`;
  const r = relay.range;
  if (r && (input.port < r.portMin || input.port > r.portMax)) {
    return `Not served by the relay: port ${input.port} is outside ${rangeText(r)}`;
  }
  return null;
}

/** Whole-list relay problem (unreachable console, bad JSON), or null. */
export function relayErrorText(relay) {
  return relay?.error ? `Relay sync problem: ${relay.error}` : null;
}

/** Notice for a DISABLED input whose preferred port an enabled input now holds, or null. */
export function portHolderNotice(input, inputs) {
  if (!input || input.enabled) return null;
  const holder = (inputs ?? []).find((o) => o.enabled && o.name !== input.name && o.port === input.port);
  return holder ? `Port ${input.port} is in use by ${holder.name} - choose another port before enabling` : null;
}
