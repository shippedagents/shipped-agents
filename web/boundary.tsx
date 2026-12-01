import { Component, type ComponentChildren } from "preact";
import { clearBuilds } from "./drafts.ts";

const stores = () => {
  try {
    return [sessionStorage, localStorage];
  } catch {
    return [];
  }
};

/**
 * Whatever a page meets that it cannot draw, the reader gets a plain page with two ways on rather than a blank one.
 * Starting a new build clears the kept builds and nothing else, so a signed hire stays where it is.
 */
export class Boundary extends Component<{ children: ComponentChildren }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div class="wrap page" role="alert">
        <header class="page-head">
          <h1>This page stopped</h1>
          <p class="lede">Something in it could not be shown. Nothing was signed or paid because of it.</p>
        </header>
        <div class="btn-row">
          <button
            type="button"
            class="btn btn-solid"
            onClick={() => {
              clearBuilds(stores());
              location.assign("/hire");
            }}
          >
            Start a new build
          </button>
          <button type="button" class="btn" onClick={() => location.reload()}>
            Reload
          </button>
        </div>
      </div>
    );
  }
}
