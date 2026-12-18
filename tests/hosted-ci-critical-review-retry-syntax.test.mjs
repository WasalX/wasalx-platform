import test from "node:test";
import { createCriticalReviewHarness } from "./hosted-ci-support.mjs";

test("critical review checks retry syntax and unreadable blobs", async (t) => {
  const { run, missing, apiError, configChange } =
    await createCriticalReviewHarness(t);

  const cases = [
    ...[
      ...[
        ["an if-header regex", 'if (ok) /"/; /*'],
        ["an if-header regex test", 'if (ok) /"/.test("x"); /*'],
        [
          "an if-header regex beside a closed comment",
          'if (ok) /"/.test("x"); /* retries: 3, */ /*',
        ],
        ["a division after a closing brace", "const y = {} / 2; /* /"],
        ["a string after a brace division", 'const y = {} / 2 + "/ /*"'],
        ["a division after a postfix increment", "const y = a++ / 2; /* /"],
        ["a string after an increment division", 'const y = a++ / 2 + "/ /*"'],
        ["an export default regex", 'export default /"/; /*'],
        ["a debugger statement regex", ["debugger", '/"/; /*']],
        ["a regex after a division", 'const x = 1 / /"/; /*'],
        ["a spread regex", 'const x = { .../"/ }; /*'],
        [
          "a regex after a line break that ends a statement",
          ['import { execFileSync } from "node:child_process"', '/"/; /*'],
        ],
        ["a TypeScript non-null division", "const y = x! / 2 /* /"],
        ["a division by a name called of", ["const of = 4;", "of / 2 /* /"]],
        [
          "a regex after a for await header",
          'for await (const x of xs) /"/; /*',
        ],
        ["a line comment ended by U+2028", "// c\u2028/*"],
        ["a line comment ended by U+2029", "// c\u2029/*"],
        ["a line comment ended by a lone carriage return", "// c\r/*"],
        ...["return", "in", "new", "default"].map((name) => [
          `a division by a private field named ${name}`,
          `const y = this.#${name} / 1 /* /`,
        ]),
      ].map(([kind, lead]) => [
        `a retry-like count changed on the line after ${kind}`,
        ["  retries: 3,"],
        ["  retries: 1,"],
        [lead].flat(),
        ["*/"],
      ]),
    ].flatMap(([name, before, after, lead, tail]) =>
      [false, true].map((queue) => [
        name + (queue ? " in queue" : " on PR"),
        {
          ...configChange(before, after, { lead, tail }),
          queue,
          comments: [],
          expected: missing,
        },
      ]),
    ),
    ...(() => {
      const change = configChange(["  retries: 2,"], ["  retries: 1,"]);
      const [[endpoint, headBlob]] = Object.entries(change.override);
      return [
        [
          "a retry exemption with an undecodable head blob binds review",
          {
            ...change,
            override: { [endpoint]: { ...headBlob, encoding: "utf-8" } },
            comments: [],
            expected: missing,
          },
        ],
        [
          "a retry exemption without a readable head blob fails closed",
          { ...change, override: {}, comments: [], expected: apiError },
        ],
      ];
    })(),
  ];
  for (const [name, input] of cases) await t.test(name, () => run(input));
});
