import { useState } from "preact/hooks";
import { useApp } from "./app.tsx";
import { isDeclined } from "./errors.ts";
import { Button, Notice, ProblemNotice } from "./ui.tsx";

/**
 * An invite link carries its code in the fragment, `#invite=`, which a browser never sends: not to the desk or its
 * ingress, not to a link preview, not in a Referer (the page's policy is no-referrer besides). The code is taken out of
 * the address bar and the history entry before the page makes any request, and kept in memory only, for the body of
 * the redemption. A link with `?invite=` is an old form whose code has already travelled; it is not honoured, so nobody
 * learns to paste codes into a query.
 */
export function takeInvite(): { code: string | null; stale: boolean } {
  const url = new URL(location.href);
  const fragment = new URLSearchParams(url.hash.slice(1));
  const code = fragment.get("invite");
  const stale = url.searchParams.has("invite");
  if (code === null && !stale) return { code: null, stale: false };
  fragment.delete("invite");
  url.searchParams.delete("invite");
  url.hash = fragment.toString();
  history.replaceState(history.state, "", url);
  return { code: code?.trim() || null, stale: stale && code === null };
}

/** Whether a wallet may hire here: false only while the desk is invite only and the wallet is not on its list. */
export async function inviteStatus(origin: string, wallet: string): Promise<boolean> {
  const response = await fetch(`${origin}/v1/invites/check?wallet=${wallet}`, { headers: { accept: "application/json" } });
  if (!response.ok) throw new Error(`The invite check answered ${response.status}.`);
  return ((await response.json()) as { invited: boolean }).invited;
}

/**
 * What an invite-only desk tells a hirer who is not known to be invited, before anything is signed: one sentence and
 * where to ask. A connected invited wallet never sees it.
 */
export function InviteNotice() {
  const { config, invited } = useApp();
  return (
    <Notice title="Shipped Agents is in private beta" role="status">
      <p>
        {invited === false ? "This wallet is not on the invite list yet." : "Hiring is open to invited wallets."} <a href={config.requestAccessUrl}>Request access</a>
      </p>
    </Notice>
  );
}

/** True when the invite notice is due: an invite-only desk, a hire that is not a renewal, and no invited wallet. */
export function useInviteGate(renewing: boolean): boolean {
  const { config, invited } = useApp();
  return config.inviteOnly === true && config.paused !== true && !renewing && invited !== true;
}

/** Redeeming the code an invite link carried: connect, sign, and on to the build sheet. */
export function RedeemInvite({ team = false }: { team?: boolean } = {}) {
  const { invite, staleInvite, invited, wallet, session, connect, redeemed, config } = useApp();
  const [state, setState] = useState<"idle" | "signing" | "done" | "gone">("idle");
  const [error, setError] = useState<unknown>(null);
  if (state === "gone") return null;
  if (state === "done") {
    const onward = () => {
      setState("gone");
      document.querySelector<HTMLElement>(team ? "#take-seats" : ".build-sheet")?.scrollIntoView({ block: "start" });
    };
    return (
      <Notice tone="gold" title="You're in" role="status" actions={<Button kind="solid" onClick={onward}>{team ? "Go to bulk hire" : "Go to the build sheet"}</Button>}>
        <p>This wallet is on the invite list. {team ? "Choose your seats below." : "Fill in the build sheet to ask for a quote."}</p>
      </Notice>
    );
  }
  if (config.inviteOnly !== true || invited === true) return null;
  if (staleInvite && !invite) {
    return (
      <Notice title="This invite link is out of date" role="status">
        <p>Ask the person who sent it for a new link. Nothing was recorded.</p>
      </Notice>
    );
  }
  if (!invite) return null;
  const sign = async () => {
    if (!session) return;
    setError(null);
    setState("signing");
    try {
      await session.client.redeemInvite(invite);
      setState("done");
      redeemed();
    } catch (failure) {
      setError(failure);
      setState("idle");
    }
  };
  return (
    <section class="stack-sm" aria-labelledby="invite-title">
      <h2 id="invite-title">Accept your invite</h2>
      <p>Your wallet signs one message naming this desk and the invite. Nothing is paid.</p>
      {error !== null && (isDeclined(error) ? <Notice tone="quiet" title="Not signed"><p>Nothing was recorded. Sign when you are ready.</p></Notice> : <ProblemNotice error={error} />)}
      <div class="btn-row">
        {wallet.account ? (
          <Button kind="solid" disabled={state === "signing" || !session} onClick={() => void sign()}>
            {state === "signing" ? "Waiting for your wallet" : "Sign to accept the invite"}
          </Button>
        ) : (
          <Button kind="solid" onClick={() => void connect()}>
            Connect a wallet
          </Button>
        )}
      </div>
    </section>
  );
}
