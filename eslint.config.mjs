import { defineConfig, globalIgnores } from "eslint/config";
import eslint from "@eslint/js";
import next from "@next/eslint-plugin-next";
import jsxA11y from "eslint-plugin-jsx-a11y";
import react from "eslint-plugin-react";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";
import tseslint from "typescript-eslint";

const globStringLiteral = "Literal:not([regex])[value=/[*]/]";
const globTemplateElement = "TemplateElement[value.cooked=/[*]/]";
const pageName = "/(^page$|Page$)/";

// Fixed sleeps in tests. Lint applies these to tests/**; tests/hosted-ci.test.mjs applies them
// to the other test files and checks each remaining sleep against .github/test-budgets.json.
const sleepMessage = "Wait for a condition or advance the test clock.";
export const fixedSleepRules = {
  "no-restricted-imports": ["error", {
    paths: ["timers/promises", "node:timers/promises"].map(name => ({
      name, importNames: ["setTimeout"], message: sleepMessage,
    })),
  }],
  "no-restricted-syntax": ["error",
    {
      selector: "CallExpression:matches([callee.name='waitForTimeout'], [callee.property.name='waitForTimeout'], [callee.property.value='waitForTimeout'])",
      message: "Wait for a browser assertion or event.",
    },
    {
      selector: "NewExpression[callee.name='Promise'] CallExpression:matches([callee.name='setTimeout'], [callee.object.name=/^(globalThis|global|window)$/]:matches([callee.property.name='setTimeout'], [callee.property.value='setTimeout'])):not(:has(CallExpression[callee.name=/^(reject|fail)$/], CallExpression[callee.name='finish'] > Identifier.arguments[name='reject']))",
      message: "Wait for a condition or advance the test clock. A rejecting deadline is allowed.",
    },
    {
      selector: "CallExpression[callee.object.name='timers'][callee.property.name='setTimeout'], CallExpression[callee.object.callee.name='require'][callee.object.arguments.0.value=/^(node:)?timers\\/promises$/][callee.property.name='setTimeout']",
      message: sleepMessage,
    },
    { selector: "CallExpression[callee.name='sleep']", message: sleepMessage },
  ],
};

const eslintConfig = defineConfig([
  globalIgnores([
    ".next/**",
    "dist/**",
    "**/dist/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
  ]),
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  react.configs.flat.recommended,
  react.configs.flat["jsx-runtime"],
  reactHooks.configs.flat["recommended-latest"],
  jsxA11y.flatConfigs.recommended,
  {
    rules: {
      // Named scroll regions take focus so keyboard users can scroll them (ScrollRegion in app/tenant-ui.tsx).
      "jsx-a11y/no-noninteractive-tabindex": ["error", { tags: [], roles: ["tabpanel", "region"], allowExpressionValues: true }],
      // list-style:none can hide list semantics in Safari/VoiceOver, so styled lists keep role="list".
      "jsx-a11y/no-redundant-roles": ["error", { ul: ["list"], ol: ["list"] }],
    },
  },
  next.configs["core-web-vitals"],
  {
    languageOptions: {
      globals: {
        ...globals.browser,
        ...globals.node,
        ...globals.serviceworker,
      },
    },
    settings: {
      react: {
        version: "detect",
      },
    },
  },
  {
    files: ["{app,components,lib,packages,services}/**/*.{js,mjs,cjs,ts,tsx,jsx,mts,cts}"],
    // The shared logger uses the console as a structured sink outside Node.
    ignores: ["packages/observability/src/index.ts"],
    rules: { "no-console": "error" },
  },
  {
    files: ["zammad-package/app/frontend/**/*.ts"],
    rules: {
      // Zammad's Vue composables support calls inside event callbacks.
      "react-hooks/rules-of-hooks": "off",
    },
  },
  {
    files: ["tests/**/*.{js,mjs,cjs,ts,tsx,jsx,mts,cts}"],
    rules: {
      ...fixedSleepRules,
      "no-restricted-syntax": [...fixedSleepRules["no-restricted-syntax"],
        {
          selector: "CallExpression:matches([callee.name='toHaveURL'], [callee.computed=false][callee.property.name='toHaveURL'], [callee.property.value='toHaveURL'])"
            + ` > .arguments:first-child:matches(${globStringLiteral}, TemplateLiteral:has(${globTemplateElement}), `
            + `BinaryExpression[operator='+']:has(${globStringLiteral}, ${globTemplateElement}))`,
          message: "String arguments to toHaveURL match literally. Use a regular expression or page.waitForURL(glob).",
        },
        {
          selector: `CallExpression:matches([callee.object.name=${pageName}], `
            + "[callee.object.type='MemberExpression']:matches("
            + `[callee.object.computed=false][callee.object.property.name=${pageName}], `
            + `[callee.object.computed=true][callee.object.property.value=${pageName}]))`
            + ":matches([callee.computed=false][callee.property.name=/^evaluate(Handle)?$/], [callee.computed=true][callee.property.value=/^evaluate(Handle)?$/])"
            + " > :matches(ArrowFunctionExpression, FunctionExpression).arguments:first-child"
            + " MemberExpression:matches([computed=false][property.name=/^(innerHTML|outerHTML|insertAdjacentHTML)$/], [computed=true][property.value=/^(innerHTML|outerHTML|insertAdjacentHTML)$/])",
          message: "Use appendChild or other safe DOM APIs inside page.evaluate() and page.evaluateHandle().",
        },
      ],
    },
  },
  {
    rules: {
      // Checkbox labels wrap their text as <span><b>title</b><small>hint</small></span>, one level past the default depth of 2.
      "jsx-a11y/label-has-associated-control": ["error", { depth: 3 }],
    },
  },
]);

export default eslintConfig;
