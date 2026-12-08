import "./zod.ts";
import { render } from "preact";
import { Offline, Root } from "./app.tsx";
import { Boundary } from "./boundary.tsx";
import { loadDesk } from "./desk.ts";
import { takeInvite } from "./invite.tsx";
import { createWallets } from "./wallet.ts";

// First, before the page asks anything of the desk or a wallet.
const invite = takeInvite();
const mount = document.getElementById("app")!;
const wallets = createWallets();

async function boot() {
  try {
    const { config, settings } = await loadDesk(location.origin);
    mount.textContent = "";
    render(
      <Boundary>
        <Root origin={location.origin} config={config} settings={settings} wallets={wallets} invite={invite} />
      </Boundary>,
      mount,
    );
  } catch (error) {
    mount.textContent = "";
    render(<Offline error={error} retry={() => void boot()} />, mount);
  }
}

void boot();
