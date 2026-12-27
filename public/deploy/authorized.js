// Hand the one-use code to the initiating tab, then discard the callback URL.
const params = new URLSearchParams(location.search);
history.replaceState(null, "", location.pathname);
window.opener?.postMessage({
  type: "ga8-github-result",
  code: params.get("code"),
  state: params.get("state"),
}, location.origin);
window.close();
