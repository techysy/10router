// Loopback callback alias: LobsterAI's portal only redirects to
// http://127.0.0.1:<port>/auth/callback, so this path renders the same relay
// page as /callback (postMessage / BroadcastChannel / localStorage).
export { default } from "../../callback/page";
