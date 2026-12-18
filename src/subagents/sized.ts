import { partModelBudgets, type Config } from "../config.ts";
import { modelSettings } from "../model-settings.ts";

/**
 * What a hire worked by subagents was sized with as it was quoted. It is kept with the quote and holds until the hire
 * ends, so a release that changes the desk's model, its limits or the parts it works at once reaches new quotes only:
 * a part budgeted for short replies is never asked for long ones, and a hire whose deadline counted on many parts at
 * once gets them.
 */
export interface Sized {
  atOnce: number;
  model: string;
  effort: Config["model"]["effort"];
  /** The most output one model request asks for. */
  outputTokens: number;
  /** The most output one part may take in all. */
  taskOutputTokens: number;
  compactAt: number;
  /** Each part's model budget in nanos, in order. */
  budgets: number[];
}

export function sizeHire(config: Config, parts: readonly { amount: string }[]): Sized {
  const { atOnce, outputTokens } = config.hire!.subagents!;
  const { taskOutputTokens, compactAt } = modelSettings(config.env);
  return { atOnce, model: config.model.name, effort: config.model.effort, outputTokens, taskOutputTokens, compactAt, budgets: partModelBudgets(config, parts) };
}
