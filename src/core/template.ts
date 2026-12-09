import { fsApi, joinPath } from "./ipc";
import gitignore from "../../templates/quad/.gitignore?raw";

const files = import.meta.glob("../../templates/quad/**/*", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;
// Dot-folders are skipped by the glob above: Claude Code agents and slash commands for the project.
const claudeFiles = import.meta.glob("../../templates/quad/.claude/**/*.md", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

const PREFIX = "../../templates/quad/";

/** Write the starter quadcopter project into `dir`. Existing files are kept. */
export async function createQuadProject(dir: string) {
  await fsApi.mkdir(dir);
  const all: Record<string, string> = { ".gitignore": gitignore };
  for (const [key, content] of Object.entries({ ...files, ...claudeFiles })) all[key.slice(PREFIX.length)] = content;
  for (const [rel, content] of Object.entries(all)) {
    const target = joinPath(dir, rel);
    if (!(await fsApi.exists(target))) await fsApi.write(target, content);
  }
}
