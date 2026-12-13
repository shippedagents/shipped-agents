import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { Button, Loading, Notice } from "../ui.tsx";

export type ModuleFile = { src: string; integrity: string } | null;

export function deferred<Parts extends object>(file: ModuleFile, host: object) {
  let parts: Parts | null = null;
  let loading: Promise<Parts> | null = null;

  /**
   * A page module, fetched once per page and checked against its sha384 by a module preload, then handed the app's
   * own modules it takes its imports from.
   */
  function loadParts(): Promise<Parts> {
    loading ??= (async () => {
      if (!file) throw new Error("This build has no matching module.");
      const preload = document.createElement("link");
      preload.rel = "modulepreload";
      preload.integrity = file.integrity;
      preload.href = file.src;
      document.head.append(preload);
      const loaded = (await import(file.src)) as Parts & { bindHost: (modules: typeof host) => void };
      loaded.bindHost(host);
      return (parts = loaded);
    })();
    return loading;
  }

  return function Later({ what, children }: { what: string; children: (parts: Parts) => ComponentChildren }) {
    const [loaded, setLoaded] = useState<Parts | null>(parts);
    const [failed, setFailed] = useState(false);
    useEffect(() => {
      if (loaded) return;
      let live = true;
      loadParts().then(
        (p) => live && setLoaded(() => p),
        () => live && setFailed(true),
      );
      return () => {
        live = false;
      };
    }, []);
    if (loaded) return <>{children(loaded)}</>;
    if (failed) {
      return (
        <Notice tone="ink" role="alert" title="This part of the page did not load" actions={<Button onClick={() => location.reload()}>Reload the page</Button>}>
          <p>Check your connection, then reload the page to try again.</p>
        </Notice>
      );
    }
    return <Loading what={what} />;
  };
}
