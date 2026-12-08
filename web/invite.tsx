import { useState } from "preact/hooks";
import { useApp } from "./app.tsx";
import { isDeclined } from "./errors.ts";
import { Button, Notice, ProblemNotice } from "./ui.tsx";

/**
 * An invite link carries its code as ?invite=. The code is taken out of the address before anything renders, so it is
 * not left in the address bar or the history entry, and kept in memory only, for the redemption.
 */
export function takeInvite(): string | null {
  const url = new URL(location.href);
  const code = url.searchParams.get("invite");
  if (code === null) return null;
  url.searchParams.delete("invite");
  history.replaceState(history.state, "", url);
  return code.trim() || null;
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
export function RedeemInvite() {
  const { invite, invited, wallet, session, connect, redeemed, config } = useApp();
  const [state, setState] = useState<"idle" | "signing" | "done" | "gone">("idle");
  const [error, setError] = useState<unknown>(null);
  if (state === "gone") return null;
  if (state === "done") {
    const onward = () => {
      setState("gone");
      document.querySelector<HTMLElement>(".build-sheet")?.scrollIntoView({ block: "start" });
    };
    return (
      <Notice tone="gold" title="You're in" role="status" actions={<Button kind="solid" onClick={onward}>Go to the build sheet</Button>}>
        <p>This wallet is on the invite list. Fill in the build sheet to ask for a quote.</p>
      </Notice>
    );
  }
  if (!invite || config.inviteOnly !== true || invited === true) return null;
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
