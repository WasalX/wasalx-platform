import { readdir, readFile } from "node:fs/promises";

const root = new URL("../../", import.meta.url);

/** The bot screens: BotAutomation.tsx and everything in app/bots. */
export const botsFiles = [
  "app/BotAutomation.tsx",
  ...(await readdir(new URL("app/bots/", root), { recursive: true }))
    .filter((name) => /\.tsx?$/u.test(name))
    .map((name) => `app/bots/${name}`)
    .sort(),
];

/** All of them as one text, for checks on the source. */
export async function readBotsSource() {
  const texts = await Promise.all(
    botsFiles.map((path) => readFile(new URL(path, root), "utf8")),
  );
  return texts.join("\n");
}
