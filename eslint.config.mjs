import { defineConfig, globalIgnores } from "eslint/config";
import eslint from "@eslint/js";
import next from "@next/eslint-plugin-next";
import jsxA11y from "eslint-plugin-jsx-a11y";
import react from "eslint-plugin-react";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";
import tseslint from "typescript-eslint";

const oxlintCoveredRules = {
  "constructor-super": "off",
  "for-direction": "off",
  "getter-return": "off",
  "no-async-promise-executor": "off",
  "no-class-assign": "off",
  "no-compare-neg-zero": "off",
  "no-cond-assign": "off",
  "no-const-assign": "off",
  "no-constant-binary-expression": "off",
  "no-constant-condition": "off",
  "no-control-regex": "off",
  "no-debugger": "off",
  "no-delete-var": "off",
  "no-dupe-class-members": "off",
  "no-dupe-else-if": "off",
  "no-dupe-keys": "off",
  "no-duplicate-case": "off",
  "no-empty-character-class": "off",
  "no-empty-pattern": "off",
  "no-empty-static-block": "off",
  "no-ex-assign": "off",
  "no-extra-boolean-cast": "off",
  "no-func-assign": "off",
  "no-global-assign": "off",
  "no-import-assign": "off",
  "no-invalid-regexp": "off",
  "no-irregular-whitespace": "off",
  "no-loss-of-precision": "off",
  "no-misleading-character-class": "off",
  "no-new-native-nonconstructor": "off",
  "no-nonoctal-decimal-escape": "off",
  "no-obj-calls": "off",
  "no-self-assign": "off",
  "no-setter-return": "off",
  "no-shadow-restricted-names": "off",
  "no-sparse-arrays": "off",
  "no-this-before-super": "off",
  "no-unreachable": "off",
  "no-unsafe-finally": "off",
  "no-unsafe-negation": "off",
  "no-unsafe-optional-chaining": "off",
  "no-unused-labels": "off",
  "no-unused-private-class-members": "off",
  "no-unused-vars": "off",
  "no-useless-backreference": "off",
  "no-useless-catch": "off",
  "no-useless-escape": "off",
  "no-with": "off",
  "require-yield": "off",
  "use-isnan": "off",
  "valid-typeof": "off",
  "@typescript-eslint/no-duplicate-enum-values": "off",
  "@typescript-eslint/no-extra-non-null-assertion": "off",
  "@typescript-eslint/no-misused-new": "off",
  "@typescript-eslint/no-non-null-asserted-optional-chain": "off",
  "@typescript-eslint/no-this-alias": "off",
  "@typescript-eslint/no-unsafe-declaration-merging": "off",
  "no-unused-expressions": "off",
  "@typescript-eslint/no-wrapper-object-types": "off",
  "@typescript-eslint/prefer-as-const": "off",
  "@typescript-eslint/prefer-namespace-keyword": "off",
  "@typescript-eslint/triple-slash-reference": "off",
  "react/jsx-key": "off",
  "react/jsx-no-duplicate-props": "off",
  "react/jsx-no-undef": "off",
  "react/no-children-prop": "off",
  "react/no-danger-with-children": "off",
  "react/no-direct-mutation-state": "off",
  "react/no-find-dom-node": "off",
  "react/no-is-mounted": "off",
  "react/no-render-return-value": "off",
  "react/no-string-refs": "off",
  "react/no-unsafe": "off",
  "@next/next/google-font-display": "off",
  "@next/next/google-font-preconnect": "off",
  "@next/next/next-script-for-ga": "off",
  "@next/next/no-async-client-component": "off",
  "@next/next/no-before-interactive-script-outside-document": "off",
  "@next/next/no-css-tags": "off",
  "@next/next/no-head-element": "off",
  "@next/next/no-img-element": "off",
  "@next/next/no-page-custom-font": "off",
  "@next/next/no-styled-jsx-in-document": "off",
  "@next/next/no-sync-scripts": "off",
  "@next/next/no-title-in-document-head": "off",
  "@next/next/no-typos": "off",
  "@next/next/no-unwanted-polyfillio": "off",
  "@next/next/inline-script-id": "off",
  "@next/next/no-assign-module-variable": "off",
  "@next/next/no-document-import-in-page": "off",
  "@next/next/no-duplicate-head": "off",
  "@next/next/no-head-import-in-document": "off",
  "@next/next/no-script-component-in-head": "off",
  "react-hooks/rules-of-hooks": "off",
  "react-hooks/exhaustive-deps": "off",
};

const globStringLiteral = "Literal:not([regex])[value=/[*]/]";
const globTemplateElement = "TemplateElement[value.cooked=/[*]/]";
const pageName = "/(^page$|Page$)/";

const eslintConfig = defineConfig([
  globalIgnores([
    ".next/**",
    "dist/**",
    "**/dist/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    ".zammad-addon/**",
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
      "jsx-a11y/no-noninteractive-tabindex": [
        "error",
        {
          tags: [],
          roles: ["tabpanel", "region"],
          allowExpressionValues: true,
        },
      ],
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
    files: [
      "{app,components,lib,packages,services}/**/*.{js,mjs,cjs,ts,tsx,jsx,mts,cts}",
    ],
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
      "no-restricted-imports": [
        "error",
        {
          paths: ["timers/promises", "node:timers/promises"].map((name) => ({
            name,
            importNames: ["setTimeout"],
            message: "Wait for a condition or advance the test clock.",
          })),
        },
      ],
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "CallExpression:matches([callee.name='waitForTimeout'], [callee.property.name='waitForTimeout'], [callee.property.value='waitForTimeout'])",
          message: "Wait for a browser assertion or event.",
        },
        {
          selector:
            "NewExpression[callee.name='Promise'] CallExpression:matches([callee.name='setTimeout'], [callee.object.name=/^(globalThis|global|window)$/]:matches([callee.property.name='setTimeout'], [callee.property.value='setTimeout'])):not(:has(CallExpression[callee.name=/^(reject|fail)$/], CallExpression[callee.name='finish'] > Identifier.arguments[name='reject']))",
          message:
            "Wait for a condition or advance the test clock. A rejecting deadline is allowed.",
        },
        {
          selector:
            "CallExpression[callee.object.name='timers'][callee.property.name='setTimeout'], CallExpression[callee.object.callee.name='require'][callee.object.arguments.0.value=/^(node:)?timers\\/promises$/][callee.property.name='setTimeout']",
          message: "Wait for a condition or advance the test clock.",
        },
        {
          selector:
            "CallExpression:matches([callee.name='toHaveURL'], [callee.computed=false][callee.property.name='toHaveURL'], [callee.property.value='toHaveURL'])" +
            ` > .arguments:first-child:matches(${globStringLiteral}, TemplateLiteral:has(${globTemplateElement}), ` +
            `BinaryExpression[operator='+']:has(${globStringLiteral}, ${globTemplateElement}))`,
          message:
            "String arguments to toHaveURL match literally. Use a regular expression or page.waitForURL(glob).",
        },
        {
          selector:
            `CallExpression:matches([callee.object.name=${pageName}], ` +
            "[callee.object.type='MemberExpression']:matches(" +
            `[callee.object.computed=false][callee.object.property.name=${pageName}], ` +
            `[callee.object.computed=true][callee.object.property.value=${pageName}]))` +
            ":matches([callee.computed=false][callee.property.name=/^evaluate(Handle)?$/], [callee.computed=true][callee.property.value=/^evaluate(Handle)?$/])" +
            " > :matches(ArrowFunctionExpression, FunctionExpression).arguments:first-child" +
            " MemberExpression:matches([computed=false][property.name=/^(innerHTML|outerHTML|insertAdjacentHTML)$/], [computed=true][property.value=/^(innerHTML|outerHTML|insertAdjacentHTML)$/])",
          message:
            "Use appendChild or other safe DOM APIs inside page.evaluate() and page.evaluateHandle().",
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
  // Oxlint owns these rules. Keep ESLint focused on rules without native oxlint coverage.
  { rules: oxlintCoveredRules },
]);

export default eslintConfig;
