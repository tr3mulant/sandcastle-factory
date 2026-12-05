/**
 * What Sandcastle's run() rejects with: Effect's FiberFailure, which copies the inner error's message
 * and name but keeps the error itself (an Effect TaggedError, not exported) only inside its Cause.
 */
export function fiberFailure(tag: string, message: string, fields: object = {}) {
  const inner = Object.assign(new Error(message), { _tag: tag, ...fields });
  return Object.assign(new Error(message), {
    name: `(FiberFailure) ${tag}`,
    [Symbol.for("effect/Runtime/FiberFailure/Cause")]: { _tag: "Fail", error: inner },
  });
}
