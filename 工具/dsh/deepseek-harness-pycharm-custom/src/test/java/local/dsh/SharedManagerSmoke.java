package local.dsh;

public final class SharedManagerSmoke {
  public static void main(String[] args) throws Exception {
    String url = DshSharedManagerClient.openSession(args[0]);
    if (!DshConnectionRules.isAuthenticationUrl(url)) throw new AssertionError("Expected authenticated DSH session");
    String second = DshSharedManagerClient.openSession(args[0]);
    if (!url.equals(second)) throw new AssertionError("Expected one shared DSH session");
    System.out.println("Shared DSH started and session reused successfully");
  }
}
