import { readFile, readdir } from "node:fs/promises";

const root = new URL("../../", import.meta.url);

/** Every source file behind the bots and actions screens. */
export async function botSourceFiles() {
  const names = await readdir(new URL("app/bots/", root), { recursive: true });
  return [
    "app/BotAutomation.tsx",
    ...names
      .filter((name) => /\.tsx?$/u.test(name))
      .map((name) => `app/bots/${name.replaceAll("\\", "/")}`)
      .sort(),
  ];
}

export async function readBotSource() {
  const files = await botSourceFiles();
  const sources = await Promise.all(
    files.map((path) => readFile(new URL(path, root), "utf8")),
  );
  return sources.join("\n");
}
