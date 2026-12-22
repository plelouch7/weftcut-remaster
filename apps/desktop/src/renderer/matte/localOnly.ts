/// `fetch` that only reaches the places `allowed` names. MediaPipe posts usage
/// metrics to Google with no switch to turn them off, and WeftCut sends nothing
/// about its use anywhere: refused once, its logger stays silent. The packaged
/// app's CSP refuses the same request; a dev build has none.
export function localOnly(fetch: typeof globalThis.fetch, allowed: readonly string[]): typeof globalThis.fetch {
  const place = (url: string) => { const u = new URL(url, allowed[0]); return `${u.protocol}//${u.host}`; };
  const places = new Set(allowed.map(place));
  return async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!places.has(place(url))) throw new TypeError("network access is off here");
    return fetch(input, init);
  };
}
