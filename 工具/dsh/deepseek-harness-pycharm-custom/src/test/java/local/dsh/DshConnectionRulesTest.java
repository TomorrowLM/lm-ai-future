package local.dsh;

public final class DshConnectionRulesTest {
  public static void main(String[] args) {
    String token = "a".repeat(64);
    check(DshConnectionRules.isSharedOrigin("http://127.0.0.1:3080/"), "shared local origin");
    check(!DshConnectionRules.isSharedOrigin("http://127.0.0.1:3081/"), "reject a second service port");
    check(DshConnectionRules.isAuthenticationUrl("http://127.0.0.1:3080/?token=" + token), "valid local authentication URL");
    check(!DshConnectionRules.isAuthenticationUrl("http://example.com:3080/?token=" + token), "reject remote host");
    check(!DshConnectionRules.isAuthenticationUrl("http://127.0.0.1:3081/?token=" + token), "reject a different DSH instance");
    check(!DshConnectionRules.isAuthenticationUrl("http://127.0.0.1:3080/?token="), "reject empty token");
    check(!DshConnectionRules.isAuthenticationUrl("http://127.0.0.1:3080/?token=" + token + "&token=" + token), "reject duplicate token");
    check(!DshConnectionRules.isAuthenticationUrl("https://127.0.0.1:3080/?token=" + token), "reject non-HTTP URL");
    System.out.println("DSH connection rules passed");
  }

  private static void check(boolean ok, String message) {
    if (!ok) throw new AssertionError(message);
  }
}
