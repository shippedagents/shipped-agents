import { A } from "./app.tsx";
import { date } from "./format.ts";
import { href } from "./routes.ts";
import type { WorkItem } from "./hire.ts";

/** The seats this browser keeps: one line for each taken on its own, and one for a whole team, which opens to its seats. */
export function KeptSeats({ items }: { items: readonly WorkItem[] }) {
  return (
    <ul class="work-list">
      {items.map((item) => (
        <li key={`${item.kind}-${item.id}`}>
          {item.kind === "team" ? (
            <details class="fold">
              <summary>{item.title}</summary>
              <p>
                {item.seats!.map((id, i) => (
                  <span key={id}>
                    {i ? ", " : ""}
                    <A href={href.seat(id)}>seat {id}</A>
                  </span>
                ))}
              </p>
            </details>
          ) : (
            <A href={href.seat(item.id)} class="title">
              Seat {item.id}
            </A>
          )}
          <span class="meta">Opened in this browser {date(item.at)}</span>
        </li>
      ))}
    </ul>
  );
}
