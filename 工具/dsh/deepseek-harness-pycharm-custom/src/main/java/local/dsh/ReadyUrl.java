package local.dsh;
import java.util.regex.*;
final class ReadyUrl {
 private static final Pattern READY = Pattern.compile("dsh web:\\s*(http://127\\.0\\.0\\.1:[0-9]+[^\\s]*)");
 static String parse(String line) { Matcher m = READY.matcher(line); return m.find() ? m.group(1) : null; }
}
