// The cross-site provider redirect cannot carry a Strict session cookie.
// Remove the authorization parameters, then finish on Hive's own origin.
(async () => {
  const query = location.search.slice(1);
  history.replaceState(null, "", location.pathname);
  const status = document.querySelector("main");
  try {
    const response = await fetch("/api/oauth/complete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query }),
    });
    if (!response.ok || !window.opener) throw new Error();
    const { nonce, grantId } = await response.json();
    window.opener.postMessage({ type: "hive-oauth", nonce, grantId }, location.origin);
    status.textContent = "Signed in. You can close this window.";
    window.close();
  } catch {
    status.textContent = "Sign-in could not be completed. Return to Hive and sign in again.";
  }
})();
