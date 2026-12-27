import { NextResponse } from "next/server";
import { getProviderConnections } from "@/models";
import { verifyDashboardPassword } from "@/lib/auth/dashboardSession";
import { readDashboardPassword } from "@/lib/auth/authHeaders";
import { hasValidCliToken } from "@/lib/auth/cliToken";
import { sealTransfer } from "@/lib/auth/secureTransfer";
import { buildExportAccounts } from "@/lib/oauth/accountTransfer";

// A local CLI call skips the password re-auth — but only with this server's
// ACTUAL token. The header's presence proves nothing: a logged-in session (or
// any LAN client of a requireLogin=false instance) can add it too.
const isCliRequest = (request) => hasValidCliToken(request);

/**
 * POST /api/oauth/transfer/export
 * Export one OAuth provider's connections as an ENCRYPTED transfer blob
 * (passphrase-scrypted, AES-256-GCM). Body: { provider, password, passphrase }.
 * `password` re-authenticates the dashboard user; `passphrase` encrypts the
 * file and is required again at import time.
 */
export async function POST(request) {
  try {
    if (!(await isCliRequest(request)) && !(await verifyDashboardPassword(readDashboardPassword(request)))) {
      return NextResponse.json({ error: "Invalid password" }, { status: 401 });
    }
    const { provider, passphrase } = await request.json();
    if (!provider || !passphrase) {
      return NextResponse.json({ error: "provider and passphrase required" }, { status: 400 });
    }

    const connections = await getProviderConnections({ provider });
    const accounts = buildExportAccounts(provider, connections);
    if (accounts.length === 0) {
      return NextResponse.json({ error: "No connections to export" }, { status: 404 });
    }

    const blob = sealTransfer({ provider, exportedAt: new Date().toISOString(), accounts }, passphrase);
    return NextResponse.json({ blob, count: accounts.length });
  } catch (error) {
    if (error.message === "PASSPHRASE_TOO_SHORT") {
      return NextResponse.json({ error: "Passphrase must be at least 4 characters" }, { status: 400 });
    }
    console.log("Error exporting oauth transfer:", error.message);
    return NextResponse.json({ error: "Export failed" }, { status: 500 });
  }
}
