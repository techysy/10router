// Both add-key validation and the saved connection test use the same verdict.
// A successful balance lookup authenticates the key even with zero credits.
export function infronKeyResult(response) {
  if (response.ok) return { valid: true, error: null };
  if (response.status === 401 || response.status === 403) {
    return { valid: false, error: "Invalid API key or insufficient permissions" };
  }
  return {
    valid: false,
    error: `Infron balance check failed (HTTP ${response.status})`,
    maintenance: response.status >= 500,
  };
}
