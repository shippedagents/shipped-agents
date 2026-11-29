import { z } from "zod";
import { PolicyError } from "../policy.ts";
import type { ToolSpec } from "../tools.ts";
import { SkillError, type Library } from "./load.ts";

const input = z.object({
  skill: z.string().min(1).max(64).describe('The skill\'s name, or "catalog" for the list of every catalog product'),
  path: z.string().min(1).max(512).default("SKILL.md").describe("A file of that skill, as the skill or its file list names it"),
  offset: z.number().int().min(0).default(0).describe("Where to start in a long file: the next value of the previous read"),
});

/**
 * `skill_read`: opens the instructions and files of the active skills, and only those. Catalog skills offered by
 * name load their body this way, and every skill's extra files are read this way, so a large catalog or a long
 * reference costs nothing until the work needs it.
 */
export function skillRead(library: Library): ToolSpec {
  const run = async ({ skill, path, offset }: z.infer<typeof input>) => {
    if (skill === "catalog") return { products: library.index() };
    try {
      return library.read(skill, path, offset);
    } catch (error) {
      if (error instanceof SkillError) throw new PolicyError(error.code, error.message);
      throw error;
    }
  };
  return {
    name: "skill_read",
    description:
      'Read a skill\'s instructions or one of its files. Use it before you rely on a catalog skill listed by name only, and when a skill\'s steps point to one of its files. With no path it returns SKILL.md and the list of the skill\'s files. skill "catalog" lists every catalog product. Long files come in pages: pass next as offset.',
    input,
    run: run as ToolSpec["run"],
  };
}
