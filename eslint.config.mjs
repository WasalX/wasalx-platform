import { defineConfig, globalIgnores } from "eslint/config";
import eslint from "@eslint/js";
import next from "@next/eslint-plugin-next";
import jsxA11y from "eslint-plugin-jsx-a11y";
import react from "eslint-plugin-react";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";
import tseslint from "typescript-eslint";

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
      "no-restricted-imports": ["error", {
        paths: ["timers/promises", "node:timers/promises"].map(name => ({
          name, importNames: ["setTimeout"], message: "Wait for a condition or advance the test clock.",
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
          message: "Wait for a condition or advance the test clock.",
        },
        {
          selector: "CallExpression:matches([callee.name='toHaveURL'], [callee.computed=false][callee.property.name='toHaveURL'], [callee.property.value='toHaveURL'])"
            + ":matches([arguments.0.type='Literal'][arguments.0.value=/[*]/], [arguments.0.type='TemplateLiteral'][arguments.0.expressions.length=0][arguments.0.quasis.0.value.cooked=/[*]/])",
          message: "String arguments to toHaveURL match literally. Use a regular expression or page.waitForURL(glob).",
        },
        {
          selector: "CallExpression[callee.object.name=/(^page$|Page$)/]:matches([callee.computed=false][callee.property.name='evaluate'], [callee.property.value='evaluate'])"
            + " > :matches(ArrowFunctionExpression, FunctionExpression).arguments:first-child"
            + " MemberExpression:matches([computed=false][property.name=/^(innerHTML|outerHTML|insertAdjacentHTML)$/], [computed=true][property.value=/^(innerHTML|outerHTML|insertAdjacentHTML)$/])",
          message: "Use appendChild or other safe DOM APIs inside page.evaluate().",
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
