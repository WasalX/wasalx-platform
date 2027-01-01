export const englishMappingMessages = {
  title: "Map message fields",
  direction: "Message direction",
  inbound: "Incoming",
  outbound: "Outgoing",
  pointer: "Provider JSON pointer",
  field: "WasalX field",
  required: "Required",
  add: "Add mapping",
  remove: "Remove mapping {number}",
  row: "Mapping {number}",
  sample: "Synthetic sample",
  local: "Local preview",
  incomingResult: "WasalX message",
  outgoingResult: "Request body",
  example: "Hello",
  empty: "No fields mapped",
  limit: "Remove a mapping to add another.",
  invalidPointer:
    "Enter a JSON pointer starting with /. Escape ~ as ~0 and / inside a key as ~1.",
  invalidField: "Choose a WasalX field.",
  collision:
    "Choose distinct destinations. A destination cannot contain another.",
  depth: "Shorten the paths to at most {depth} levels.",
  other: "Fix the mappings under {direction}.",
  INVALID_DRAFT: "Check the field paths and mapping limits.",
  INVALID_SAMPLE: "Enter valid JSON in the sample.",
  MISSING_REQUIRED: "Add the missing required fields to the sample.",
  LIMIT_EXCEEDED:
    "Reduce the size or nesting of the sample, mappings or result.",
  INVALID_MAPPING:
    "Check the field paths and body template. Remove any secret references.",
} as const;
