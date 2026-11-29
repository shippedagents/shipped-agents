/** Prometheus text exposition: counters and histograms kept in memory, gauges read from the store when scraped. */
type Labels = Record<string, string>;

export interface Sample {
  labels?: Labels;
  value: number;
}

export interface Gauge {
  name: string;
  help: string;
  samples: Sample[];
}

const BUCKETS = [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];
const PREFIX = "shipped_agents_";

const escape = (value: string) => value.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"');
const labelText = (labels: Labels = {}) => {
  const entries = Object.entries(labels);
  return entries.length ? `{${entries.map(([k, v]) => `${k}="${escape(v)}"`).join(",")}}` : "";
};
const keyOf = (labels: Labels) => JSON.stringify(Object.entries(labels).sort(([a], [b]) => a.localeCompare(b)));

export function metrics() {
  const counters = new Map<string, { help: string; values: Map<string, { labels: Labels; value: number }> }>();
  const histograms = new Map<string, { help: string; values: Map<string, { labels: Labels; counts: number[]; sum: number; count: number }> }>();

  return {
    count(name: string, help: string, labels: Labels = {}, by = 1) {
      const metric = counters.get(name) ?? { help, values: new Map() };
      counters.set(name, metric);
      const key = keyOf(labels);
      const entry = metric.values.get(key) ?? { labels, value: 0 };
      entry.value += by;
      metric.values.set(key, entry);
    },
    observe(name: string, help: string, labels: Labels, seconds: number) {
      const metric = histograms.get(name) ?? { help, values: new Map() };
      histograms.set(name, metric);
      const key = keyOf(labels);
      const entry = metric.values.get(key) ?? { labels, counts: BUCKETS.map(() => 0), sum: 0, count: 0 };
      BUCKETS.forEach((bound, i) => {
        if (seconds <= bound) entry.counts[i]!++;
      });
      entry.sum += seconds;
      entry.count++;
      metric.values.set(key, entry);
    },
    render(gauges: Gauge[] = []): string {
      const lines: string[] = [];
      for (const [name, { help, values }] of counters) {
        lines.push(`# HELP ${PREFIX}${name} ${help}`, `# TYPE ${PREFIX}${name} counter`);
        for (const { labels, value } of values.values()) lines.push(`${PREFIX}${name}${labelText(labels)} ${value}`);
      }
      for (const [name, { help, values }] of histograms) {
        lines.push(`# HELP ${PREFIX}${name} ${help}`, `# TYPE ${PREFIX}${name} histogram`);
        for (const { labels, counts, sum, count } of values.values()) {
          BUCKETS.forEach((bound, i) => lines.push(`${PREFIX}${name}_bucket${labelText({ ...labels, le: String(bound) })} ${counts[i]}`));
          lines.push(`${PREFIX}${name}_bucket${labelText({ ...labels, le: "+Inf" })} ${count}`, `${PREFIX}${name}_sum${labelText(labels)} ${sum}`, `${PREFIX}${name}_count${labelText(labels)} ${count}`);
        }
      }
      for (const { name, help, samples } of gauges) {
        lines.push(`# HELP ${PREFIX}${name} ${help}`, `# TYPE ${PREFIX}${name} gauge`);
        for (const { labels, value } of samples) lines.push(`${PREFIX}${name}${labelText(labels)} ${value}`);
      }
      return `${lines.join("\n")}\n`;
    },
  };
}

export type Metrics = ReturnType<typeof metrics>;
