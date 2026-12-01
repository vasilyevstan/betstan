// Opt-in proof only. Never infer a target from the active Docker context.
export function proofTarget(context?: string, container?: string) {
  const namedForTests = (name?: string): name is string => !!name
    && /^[a-z0-9][a-z0-9_.-]*$/i.test(name)
    && /(?:^|[-_.])(?:test|proof)(?:$|[-_.])/i.test(name);
  if (!namedForTests(context) || !namedForTests(container)) {
    throw new Error("Set TENNIS_TRANSPORT_CONTEXT and TENNIS_TRANSPORT_CONTAINER to dedicated test/proof names");
  }
  return { context, container };
}

export function loopbackBinding(output: string): string {
  // Inspect *all* bindings for the AMQP port; selecting the first could hide
  // a wildcard publication on the second line. Do not resolve DNS names.
  const binding = output.trim();
  const match = /^(?:127\.0\.0\.1|\[::1\]):([1-9]\d{0,4})$/.exec(binding);
  if (!match || Number(match[1]) > 65535) throw new Error("Expected exactly one loopback AMQP port mapping");
  return binding;
}
