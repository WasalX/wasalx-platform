export type ReplyValues = { customer: string; agent: string; case: string };

/** Null when the text needs a value that is not known, so no placeholder can reach a customer. */
export function fillSavedReply(body: string, values: ReplyValues) {
  let missing = false;
  const text = body.replace(
    /\{(customer|agent|case)\}/gu,
    (_match, name: keyof ReplyValues) => {
      if (!values[name]) missing = true;
      return values[name];
    },
  );
  return missing ? null : text;
}

/** Puts a saved reply where the person typed "/", otherwise after what is there. */
export function withSavedReply(draft: string, text: string) {
  const kept = /(?:^|\s)\/\S*$/u.test(draft)
    ? draft.replace(/\/\S*$/u, "")
    : draft;
  return !kept || /\s$/u.test(kept) ? kept + text : `${kept} ${text}`;
}
