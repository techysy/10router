import { getConsistentMachineId } from "@/shared/utils/machineId";
import { readCliToken } from "./authHeaders";
import { safeEqual } from "./safeEqual";

const CLI_TOKEN_SALT = "9r-cli-auth";

/**
 * Does this request carry THIS server's CLI token — compared by value?
 *
 * The one definition of "a trusted local CLI call", shared by the dashboard
 * guard and by every route that re-checks the token itself (database export /
 * import, credential exports, usage import). Those routes used to test the
 * header's PRESENCE on the assumption that the guard had already validated
 * it. The assumption breaks whenever a route is reachable through another
 * credential: a logged-in session — or any LAN client of a requireLogin=false
 * instance — could add `x-10r-cli-token: x` and skip the password re-auth
 * these routes exist for. Compare the value; never trust presence.
 */
export async function hasValidCliToken(request) {
  const token = readCliToken(request);
  if (!token) return false;
  return safeEqual(token, await getConsistentMachineId(CLI_TOKEN_SALT));
}
