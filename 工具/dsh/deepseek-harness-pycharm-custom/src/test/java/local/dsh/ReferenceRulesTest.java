package local.dsh;
import java.nio.file.*;
public class ReferenceRulesTest {
  public static void main(String[] args) throws Exception {
    Path root = Files.createTempDirectory("dsh-ref-test");
    Path file = Files.writeString(root.resolve("example.py"), "line1\nline2\n");
    check(ReferenceRules.withinProject(root, file), "existing project file");
    check(!ReferenceRules.withinProject(root, root.resolve("../outside.py")), "reject outside path");
    check(ReferenceRules.endLine(0, 6, "line1\nline2\n") == 1, "selection ending at next line start");
    check(ReferenceRules.endLine(0, 7, "line1\nline2\n") == 2, "selection including next line");
    System.out.println("reference rules passed");
  }
  static void check(boolean ok, String message) { if (!ok) throw new AssertionError(message); }
}
