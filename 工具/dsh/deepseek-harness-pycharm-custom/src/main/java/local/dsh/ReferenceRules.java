package local.dsh;
import java.nio.file.Path;
import java.io.IOException;
public final class ReferenceRules {
  private ReferenceRules() {}
  public static boolean withinProject(Path project, Path file) {
    try { return file.toRealPath().startsWith(project.toRealPath()); }
    catch (IOException e) { return false; }
  }
  public static int endLine(int startOffset, int endOffset, String text) {
    if (startOffset < 0 || endOffset <= startOffset || endOffset > text.length()) throw new IllegalArgumentException("invalid selection");
    int line = 1;
    for (int i = 0; i < endOffset; i++) if (text.charAt(i) == '\n' && i != endOffset - 1) line++;
    return line;
  }
}
