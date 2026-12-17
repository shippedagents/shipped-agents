interface Waiter {
  job: string;
  deadline: number;
  order: number;
  start: () => void;
}

/**
 * The desk's turns at running a part: at most `atOnce` at a time over every hire. The next turn goes to the hire with
 * the fewest parts running, then to the one due first, then to whoever asked first, so one large hire never holds the
 * others up. Turns start `apart` ms after one another: a model provider limits how fast traffic rises as well as how
 * high. A hire at work keeps the turns it was sized with (`room`), whatever the setting is now.
 */
export function turns(atOnce: number, { apart = 250 }: { apart?: number } = {}) {
  const waiting: Waiter[] = [];
  const running = new Map<string, number>();
  const rooms = new Set<{ turns: number }>();
  const most = () => Math.max(atOnce, ...[...rooms].map((r) => r.turns));
  let busy = 0;
  let asked = 0;
  let last = 0;
  let timer: NodeJS.Timeout | null = null;

  function next() {
    if (timer || busy >= most() || !waiting.length) return;
    const wait = last + apart - Date.now();
    if (wait > 0) {
      timer = setTimeout(() => {
        timer = null;
        next();
      }, wait);
      return;
    }
    waiting.sort((a, b) => (running.get(a.job) ?? 0) - (running.get(b.job) ?? 0) || a.deadline - b.deadline || a.order - b.order);
    last = Date.now();
    waiting.shift()!.start();
    next();
  }

  return {
    /** Room for at least `turns` at once, until what it returns is called. */
    room(turns: number): () => void {
      const held = { turns };
      rooms.add(held);
      next();
      return () => void rooms.delete(held);
    },
    /** Resolves with what gives the turn back once it comes, or null when `signal` aborts first. */
    take(job: string, deadline: number, signal: AbortSignal): Promise<(() => void) | null> {
      return new Promise((resolve) => {
        if (signal.aborted) return resolve(null);
        const waiter: Waiter = {
          job,
          deadline,
          order: asked++,
          start: () => {
            signal.removeEventListener("abort", leave);
            busy++;
            running.set(job, (running.get(job) ?? 0) + 1);
            let held = true;
            resolve(() => {
              if (!held) return;
              held = false;
              busy--;
              const left = running.get(job)! - 1;
              if (left) running.set(job, left);
              else running.delete(job);
              next();
            });
          },
        };
        const leave = () => {
          waiting.splice(waiting.indexOf(waiter), 1);
          resolve(null);
        };
        signal.addEventListener("abort", leave, { once: true });
        waiting.push(waiter);
        next();
      });
    },
    busy: () => busy,
    waiting: () => waiting.length,
  };
}

export type Turns = ReturnType<typeof turns>;
