import { DeployError } from "./automation.js";

const base64url = bytes => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");

async function broker(options = {}) {
  const response = await fetch("./auth", {
    ...options, cache: "no-store", credentials: "omit", redirect: "error",
    referrerPolicy: "no-referrer", signal: AbortSignal.timeout(60000),
  });
  if (!response.headers.get("Content-Type")?.includes("application/json")) {
    throw new DeployError("The GitHub App authorization service is unavailable. Contact the site owner.");
  }
  const result = await response.json();
  if (!response.ok) throw new DeployError(result.error || "GitHub authorization unavailable.");
  return result;
}

export async function appConfig() {
  const config = await broker();
  if (!/^[a-z0-9-]+$/.test(config.slug || "") || !config.clientId) {
    throw new DeployError("The GitHub App is not configured.");
  }
  return config;
}

export async function authorize({ slug, clientId }, name, installed, progress) {
  // Open the popup within the click gesture, before any network awaits.
  const popup = window.open("about:blank", "_blank", "popup,width=590,height=740");
  if (!popup) throw new DeployError("Allow the GitHub authorization popup and try again.");
  try {
    const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
    const state = base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
    const target = new URL(installed ? "https://github.com/login/oauth/authorize" :
      "https://github.com/apps/" + slug + "/installations/new");
    target.searchParams.set("state", state);
    if (installed) {
      target.searchParams.set("client_id", clientId);
      target.searchParams.set("redirect_uri", new URL("./authorized", location.href).href);
      target.searchParams.set("code_challenge", state);
      target.searchParams.set("code_challenge_method", "S256");
    }
    progress("Approve the GitHub App in the popup. Keep this tab open.");
    const code = await new Promise((resolve, reject) => {
      const finish = (value, error) => {
        window.removeEventListener("message", receive);
        clearInterval(timer);
        if (error) reject(new DeployError(error));
        else resolve(value);
      };
      const receive = event => {
        if (event.origin !== location.origin || event.source !== popup || event.data?.type !== "ga8-github-result") return;
        if (event.data.state !== state || !event.data.code) {
          finish(null, "GitHub did not confirm authorization. Start again.");
        } else finish(event.data.code);
      };
      const deadline = Date.now() + 300000;
      const timer = setInterval(() => {
        if (popup.closed || Date.now() >= deadline) finish(null, "Authorization closed or timed out. Try again.");
      }, 1000);
      window.addEventListener("message", receive);
      popup.location.replace(target.href);
    });
    progress("Creating your private deployment repository…");
    return await broker({
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, state, verifier, name, installed }),
    });
  } finally {
    popup.close();
  }
}
