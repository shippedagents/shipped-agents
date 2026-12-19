import { once } from "node:events";
import { createServer, type Server } from "node:http";

/**
 * A stand-in for the runner's allow-list proxy and a client's site behind it, for the browser and supervisor tests: one
 * HTTP proxy on 127.0.0.1:3128, where a runner VM's forwarder listens, that serves the test site's pages for the hosts
 * it allows and refuses every other, as the proxy on the runner's host does. Nothing here reaches a network.
 */

export const SITE = "app.shipped.test";
/** A host the proxy lets through but the hire does not list as a site: pages may load from it, never open on it. */
export const CDN = "cdn.shipped.test";
/** A host the proxy refuses. */
export const ELSEWHERE = "elsewhere.shipped.test";
export const PROXY_PORT = 3128;

const html = (title: string, body: string, head = "") => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>${head}</head><body>${body}</body></html>`;

const PAGES: Record<string, (host: string) => { status?: number; type?: string; body: string }> = {
  "/": () => ({
    body: html(
      "Shipped test site",
      `<h1>Shipped test site</h1>
      <nav><a href="/login">Sign in</a> <a href="/wallet">Wallet</a> <a href="http://${ELSEWHERE}/">Elsewhere</a> <a href="/popup">Popup</a></nav>
      <img src="/missing.png" alt="missing">
      <script src="http://${CDN}/app.js"></script>
      <script src="http://${ELSEWHERE}/tracker.js"></script>
      <script>console.error("the test site's own console error"); console.warn("a warning from the test site");</script>`,
    ),
  }),
  "/login": () => ({
    body: html(
      "Sign in",
      `<form onsubmit="event.preventDefault(); document.querySelector('#done').textContent = 'Signed in as ' + this.email.value + ' with a password of ' + this.password.value.length + ' characters';">
        <label>Email <input name="email" type="email"></label>
        <label>Password <input name="password" type="password" autocomplete="current-password"></label>
        <label>Card number <input name="cardNumber" autocomplete="cc-number"></label>
        <label>Security code <input name="cvc"></label>
        <button>Sign in</button>
      </form><p id="done"></p>
      <script>document.querySelector("input[name=password]").addEventListener("change", (e) => console.warn("typed " + e.target.value));</script>`,
    ),
  }),
  "/wallet": () => ({
    body: html(
      "Wallet sign-in",
      `<button id="connect">Sign in with wallet</button> <button id="send">Send a transaction</button>
      <p id="account"></p><p id="signature"></p><p id="sent"></p><p id="wallets"></p>
      <script>
        const announced = [];
        window.addEventListener("eip6963:announceProvider", (e) => { announced.push(e.detail.info.name + " " + e.detail.info.rdns); document.querySelector("#wallets").textContent = announced.join(", "); });
        window.dispatchEvent(new Event("eip6963:requestProvider"));
        document.querySelector("#connect").onclick = async () => {
          const [account] = await window.ethereum.request({ method: "eth_requestAccounts" });
          document.querySelector("#account").textContent = account;
          const message = "Sign in to the Shipped test site\\nNonce: 42";
          const signature = await window.ethereum.request({ method: "personal_sign", params: [message, account] });
          document.querySelector("#signature").textContent = signature;
        };
        document.querySelector("#send").onclick = async () => {
          try {
            await window.ethereum.request({ method: "eth_sendTransaction", params: [{ from: document.querySelector("#account").textContent, to: "0x0000000000000000000000000000000000000001", value: "0x1" }] });
            document.querySelector("#sent").textContent = "sent";
          } catch (error) {
            document.querySelector("#sent").textContent = "refused " + error.code + ": " + error.message;
          }
        };
      </script>`,
    ),
  }),
  "/storage": () => ({
    body: html("Visits", `<p id="visit"></p><script>document.querySelector("#visit").textContent = localStorage.getItem("seen") ? "returning visit" : "first visit"; localStorage.setItem("seen", "1");</script>`),
  }),
  "/checks": () => ({
    body: html("Checks", `<div style="width: 2000px">wide</div><button style="width: 20px; height: 20px; padding: 0">x</button><a href="/">a link</a><img src="/missing.png" alt="broken">`),
  }),
  "/captcha": () => ({ body: html("Captcha", `<p>Prove you are human</p><iframe src="http://${CDN}/recaptcha/api2/anchor" title="captcha" width="300" height="80"></iframe>`) }),
  "/popup": () => ({ body: html("Popup", `<a id="away" href="http://${ELSEWHERE}/" target="_blank">Open elsewhere</a> <a id="here" href="/storage" target="_blank">Open here</a>`) }),
  "/app.js": () => ({ type: "text/javascript", body: "window.fromCdn = true;" }),
};

/** The proxy and the site behind it, listening until `close`. */
export async function startSite(): Promise<{ close: () => Promise<void>; requests: string[] }> {
  const requests: string[] = [];
  const server: Server = createServer((req, res) => {
    // A proxy is sent the whole URL; the host decides what it serves, as the runner's allow-list does.
    const url = URL.canParse(req.url ?? "") ? new URL(req.url!) : new URL(req.url ?? "/", `http://${req.headers.host ?? "unknown"}`);
    requests.push(`${req.method} ${url.host}${url.pathname}`);
    if (url.hostname !== SITE && url.hostname !== CDN) {
      res.writeHead(403, { "content-type": "text/plain" }).end(`${url.hostname} is not on this workroom's list.\n`);
      return;
    }
    const page = PAGES[url.pathname]?.(url.hostname);
    if (!page) {
      res.writeHead(404, { "content-type": "text/plain" }).end("not here\n");
      return;
    }
    res.writeHead(page.status ?? 200, { "content-type": page.type ?? "text/html; charset=utf-8" }).end(page.body);
  });
  server.on("connect", (_req, socket) => socket.end("HTTP/1.1 403 Forbidden\r\n\r\n"));
  server.listen(PROXY_PORT, "127.0.0.1");
  await once(server, "listening");
  return {
    requests,
    close: async () => {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  };
}
