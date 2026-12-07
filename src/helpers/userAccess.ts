/** Apply account restrictions to login, refresh, and existing sessions. */
export function userAccessError(user: { status?: string | null; isVerified?: boolean | null }) {
  if (user.status === "suspended") {
    return { status: "fail", code: "ACCOUNT_SUSPENDED", message: "Your account has been suspended. Please contact support." };
  }
  if (user.status === "pending" || !user.isVerified) {
    return { status: "fail", code: "EMAIL_NOT_VERIFIED", message: "Verify your email before signing in." };
  }
  if (user.status !== "active") {
    return { status: "fail", code: "ACCOUNT_UNAVAILABLE", message: "Your account is currently unavailable. Please contact support." };
  }
  return null;
}
