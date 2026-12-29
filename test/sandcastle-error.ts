/** What Sandcastle's calls reject with: its own Effect TaggedError, an Error carrying `_tag`. */
export function sandcastleError(
  tag: string,
  message: string,
  fields: object = {},
) {
  return Object.assign(new Error(message), { _tag: tag, ...fields });
}
