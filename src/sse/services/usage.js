import { getUsageForProvider as readUsage } from "open-sse/services/usage.js";

// Keep database writes out of open-sse. All three quota paths (dashboard,
// background refresh and connection test) can be the first claim of the day.
export function getUsageForProvider(connection, proxyOptions, options) {
  if (connection.provider !== "phanthycode" || !connection.id || connection.external) {
    return readUsage(connection, proxyOptions, options);
  }
  return readUsage(connection, proxyOptions, {
    ...options,
    async onDailyLogin(result) {
      const { recordPhanthyCodeLogin } = await import("./phanthycodeCheckin.js");
      await recordPhanthyCodeLogin(connection.id, result);
    },
  });
}
