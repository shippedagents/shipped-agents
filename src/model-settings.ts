// The model loop's own settings, read apart from the loop so the desk's config can check budgets against them.
/**
 * Env: `SA_MAX_TOKENS_PER_TURN` (64,000), `SA_COMPACT_AT` (150,000 input tokens), `SA_TASK_MAX_INPUT_TOKENS`
 * (4,000,000, cache reads included) and `SA_TASK_MAX_OUTPUT_TOKENS` (200,000): the last two are a task's ceilings.
 * `SA_METER`: 1 shows the model its meter.
 */
export function modelSettings(env: NodeJS.ProcessEnv = process.env) {
  const flag = (key: string) => {
    const value = env[key] ?? "0";
    if (value !== "0" && value !== "1") throw new Error(`${key} is 1 or 0.`);
    return value === "1";
  };
  const int = (key: string, fallback: number, min: number) => {
    const value = Number(env[key] ?? fallback);
    if (!Number.isInteger(value) || value < min) throw new Error(`${key} is a whole number of at least ${min}.`);
    return value;
  };
  return {
    maxTokens: int("SA_MAX_TOKENS_PER_TURN", 64_000, 4_096),
    compactAt: int("SA_COMPACT_AT", 150_000, 50_000),
    taskInputTokens: int("SA_TASK_MAX_INPUT_TOKENS", 4_000_000, 100_000),
    taskOutputTokens: int("SA_TASK_MAX_OUTPUT_TOKENS", 200_000, 10_000),
    meter: flag("SA_METER"),
  };
}
