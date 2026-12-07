package local.dsh;
public final class ReadyUrlTest {
 public static void main(String[] args) {
  String expected="http://127.0.0.1:12345/?token=test-token";
  if (!expected.equals(ReadyUrl.parse("dsh web: "+expected))) throw new AssertionError("ready address should be extracted");
  if (ReadyUrl.parse("dsh web: http://example.com:12345/") != null) throw new AssertionError("non-loopback address must be rejected");
  if (ReadyUrl.parse("unrelated output") != null) throw new AssertionError("unrelated output must be ignored");
  System.out.println("ready URL test passed");
 }
}
